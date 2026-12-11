"""player.py - Burbles' pops through the car's announcement channel (SmartX overlay), for burbles-audiod.

    python3 -I player.py <device> <rate>

S16LE mono frames come on stdin. Each line "need <frames>" on stdout asks for that many more: a buffer full first,
then what each write played, so no more than the buffer and a period ever wait between the daemon and the speaker,
and nothing piles up. Exits 0 at the end of stdin, EXIT_OPEN when the device does not open, EXIT_FAILED when
playing fails for good.

The head unit has libasound but no aplay: mgu-python (3.12) drives libasound through ctypes, as pnda420/sounds'
alsa_play.py does (MIT). SmartX creates /run/smartx/smartx_<channel>_p.lock when a channel opens; created by root
(this daemon), BMW's own audio processes can no longer open that channel and CarPlay stays silent until a restart,
so the lock is created first, owned like /run/smartx, LOCK_MODE (pnda420/sounds measured both in a car).
"""
import ctypes
import os
import stat
import sys

LIBASOUND = 'libasound.so.2'
SND_PCM_STREAM_PLAYBACK = 0
SND_PCM_FORMAT_S16_LE = 2
SND_PCM_ACCESS_RW_INTERLEAVED = 3
SOFT_RESAMPLE = 1
RECOVER_SILENT = 1
CHANNELS = 1
FRAME_BYTES = 2
LATENCY_US = 100000             # asked for; SmartX sets its own (3 periods of 1024 frames seen on a 48 kHz channel)
SMARTX_DIR = '/run/smartx'
SMARTX_DEVICE = 'smartx:'
LOCK_MODE = 0o660
LOCK_OPEN = os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK
EXIT_OPEN = 2
EXIT_FAILED = 3


class AlsaError(Exception):
    pass


class LockError(Exception):
    pass


def load_alsa(name=LIBASOUND):
    lib = ctypes.CDLL(name)
    lib.snd_strerror.restype = ctypes.c_char_p
    lib.snd_strerror.argtypes = [ctypes.c_int]
    lib.snd_pcm_open.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_char_p, ctypes.c_int, ctypes.c_int]
    lib.snd_pcm_set_params.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint,
                                       ctypes.c_int, ctypes.c_uint]
    lib.snd_pcm_get_params.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong)]
    lib.snd_pcm_writei.restype = ctypes.c_long
    lib.snd_pcm_writei.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong]
    lib.snd_pcm_recover.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
    lib.snd_pcm_close.argtypes = [ctypes.c_void_p]
    return lib


def check(lib, code, what):
    """code, an ALSA call's result; AlsaError with ALSA's own words when it is an error."""
    if code < 0:
        raise AlsaError('%s: %s (%d)' % (what, lib.snd_strerror(code).decode('utf-8', 'replace'), code))
    return code


def prepare_lock(device, smartx_dir=SMARTX_DIR):
    """Creates SmartX's lock file for device ('[plug:]smartx:<channel>') before the channel opens, owned like
    smartx_dir and LOCK_MODE. Returns its path.

    Root changes the lock in a folder SmartX's user can write: through what it opened, never following a link there
    (OSError ELOOP) or waiting on a FIFO without a reader (OSError ENXIO), and only a plain file with no other name
    (LockError). Anything planted at the lock's name would otherwise hand the file behind it to that user."""
    if SMARTX_DEVICE not in device:
        raise ValueError('not a SmartX device: ' + device)
    lock = os.path.join(smartx_dir, 'smartx_%s_p.lock' % device.split(SMARTX_DEVICE, 1)[1])
    owner = os.stat(smartx_dir)
    fd = os.open(lock, LOCK_OPEN, LOCK_MODE)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            raise LockError('%s is not a plain file of its own: mode %o, %d names' % (lock, st.st_mode, st.st_nlink))
        os.fchown(fd, owner.st_uid, owner.st_gid)
        os.fchmod(fd, LOCK_MODE)
    finally:
        os.close(fd)
    return lock


def open_pcm(lib, device, rate):
    pcm = ctypes.c_void_p()
    check(lib, lib.snd_pcm_open(ctypes.byref(pcm), device.encode(), SND_PCM_STREAM_PLAYBACK, 0), 'open ' + device)
    try:
        check(lib, lib.snd_pcm_set_params(pcm, SND_PCM_FORMAT_S16_LE, SND_PCM_ACCESS_RW_INTERLEAVED, CHANNELS, rate,
                                          SOFT_RESAMPLE, LATENCY_US), 'set_params %d Hz' % rate)
    except AlsaError:
        lib.snd_pcm_close(pcm)
        raise
    return pcm


def sizes(lib, pcm):
    """(buffer, period) in frames, as the channel set them."""
    buffer, period = ctypes.c_ulong(), ctypes.c_ulong()
    check(lib, lib.snd_pcm_get_params(pcm, ctypes.byref(buffer), ctypes.byref(period)), 'get_params')
    return buffer.value, period.value


def ask(out, frames):
    os.write(out, b'need %d\n' % frames)


def read_frames(inp, frames):
    """Up to frames whole frames from inp; fewer only at its end."""
    want = frames * FRAME_BYTES
    data = b''
    while len(data) < want:
        part = os.read(inp, want - len(data))
        if not part:
            break
        data += part
    return data[:len(data) - len(data) % FRAME_BYTES]


def play(lib, pcm, period, inp, out):
    """Plays what inp sends, a period at a time, asking out for each period it took. Returns at the end of inp.
    An underrun (the daemon late) or a suspend drops that period: it is never queued for later."""
    while True:
        data = read_frames(inp, period)
        if not data:
            return
        frames = len(data) // FRAME_BYTES
        written = lib.snd_pcm_writei(pcm, data, frames)
        if written < 0:
            check(lib, lib.snd_pcm_recover(pcm, written, RECOVER_SILENT), 'recover from %d' % written)
        ask(out, frames)


def main(argv, smartx_dir=SMARTX_DIR):
    device, rate = argv[1], int(argv[2])
    lib = load_alsa()
    prepare_lock(device, smartx_dir)
    try:
        pcm = open_pcm(lib, device, rate)
    except AlsaError as e:
        sys.stderr.write('player: %s\n' % e)
        return EXIT_OPEN
    try:
        buffer, period = sizes(lib, pcm)
        sys.stderr.write('player: %s at %d Hz, buffer %d frames, period %d\n' % (device, rate, buffer, period))
        ask(sys.stdout.fileno(), buffer)
        play(lib, pcm, period, sys.stdin.fileno(), sys.stdout.fileno())
    except AlsaError as e:
        sys.stderr.write('player: %s\n' % e)
        return EXIT_FAILED
    except BrokenPipeError:
        sys.stderr.write('player: the daemon closed the pipe\n')
    finally:
        lib.snd_pcm_close(pcm)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
