"""test_player.py - player.py's tests:  python3 -I test/burbles/test_player.py  (run_tests.js runs it too)

player.py drives libasound through ctypes. FakeAlsa stands in for it here: it records every call in order and
answers as ALSA does (an error is a negative errno, snd_strerror gives its words), so each test shows what reached
the device and when. Verbose on purpose: every step says what went in and what came out.
"""
import ctypes
import errno
import importlib.util
import os
import stat
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PLAYER_PY = os.path.join(HERE, '..', '..', 'tools', 'burbles-audiod', 'player.py')
_spec = importlib.util.spec_from_file_location('player', PLAYER_PY)
player = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(player)

DEVICE = 'plug:smartx:Media_Overlay_Converter_Source_CF_24_MONO'
LOCK_NAME = 'smartx_Media_Overlay_Converter_Source_CF_24_MONO_p.lock'
RATE = 24000
BUFFER, PERIOD = 3072, 1024
OTHER_MODE = 0o600
LINUX_ESTRPIPE = 86            # ALSA's error after a suspend; macOS's errno module has no ESTRPIPE


def say(text):
    print('    ' + text)


class FakeAlsa:
    """libasound as player.py calls it. write_errors: codes snd_pcm_writei returns, one per call, before it plays."""

    def __init__(self, open_error=0, params_error=0, recover_error=0, write_errors=()):
        self.open_error, self.params_error, self.recover_error = open_error, params_error, recover_error
        self.write_errors = list(write_errors)
        self.calls = []
        self.played = b''

    def snd_strerror(self, code):
        return os.strerror(-code).encode()

    def snd_pcm_open(self, ref, name, stream, mode):
        self.calls.append(('open', name, stream, mode))
        return self.open_error

    def snd_pcm_set_params(self, pcm, fmt, access, channels, rate, resample, latency):
        self.calls.append(('set_params', fmt, access, channels, rate, resample, latency))
        return self.params_error

    def snd_pcm_get_params(self, pcm, buffer, period):
        buffer._obj.value, period._obj.value = BUFFER, PERIOD
        self.calls.append(('get_params',))
        return 0

    def snd_pcm_writei(self, pcm, data, frames):
        if self.write_errors:
            code = self.write_errors.pop(0)
            self.calls.append(('writei', frames, code))
            return code
        self.calls.append(('writei', frames))
        self.played += data[:frames * player.FRAME_BYTES]
        return frames

    def snd_pcm_recover(self, pcm, code, silent):
        self.calls.append(('recover', code, silent))
        return self.recover_error

    def snd_pcm_close(self, pcm):
        self.calls.append(('close',))


def frames_of(count, first=0):
    """count S16LE mono frames, each a different number from first on, so any reordering shows."""
    return b''.join(((first + i) % 32768).to_bytes(2, 'little', signed=True) for i in range(count))


def pipe_with(data):
    """A pipe's read end that gives data, then its end."""
    r, w = os.pipe()
    os.write(w, data)
    os.close(w)
    return r


def asked(fd):
    """The "need" lines written to a pipe's read end fd, as frame counts."""
    out = b''
    while True:
        part = os.read(fd, 4096)
        if not part:
            break
        out += part
    os.close(fd)
    return [int(line.split()[1]) for line in out.decode().splitlines()]


class Check(unittest.TestCase):
    def test_an_error_code_raises_with_alsas_words_a_result_passes(self):
        alsa = FakeAlsa()
        self.assertEqual(player.check(alsa, 7, 'writei'), 7)
        with self.assertRaises(player.AlsaError) as e:
            player.check(alsa, -errno.EBUSY, 'open ' + DEVICE)
        say('check(-EBUSY) -> ' + str(e.exception))
        self.assertIn(os.strerror(errno.EBUSY), str(e.exception))
        self.assertIn('(%d)' % -errno.EBUSY, str(e.exception))
        self.assertIn(DEVICE, str(e.exception))


class PrepareLock(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='smartx-')

    def test_creates_the_channels_lock_owned_like_the_folder_0660(self):
        lock = player.prepare_lock(DEVICE, self.dir)
        st, folder = os.stat(lock), os.stat(self.dir)
        say('lock %s: mode %o, owner %d:%d (folder %d:%d)' % (lock, stat.S_IMODE(st.st_mode), st.st_uid, st.st_gid,
                                                               folder.st_uid, folder.st_gid))
        self.assertEqual(os.path.basename(lock), LOCK_NAME)
        self.assertEqual(stat.S_IMODE(st.st_mode), player.LOCK_MODE)
        self.assertEqual((st.st_uid, st.st_gid), (folder.st_uid, folder.st_gid))

    def test_a_lock_already_there_gets_the_mode_back(self):
        path = os.path.join(self.dir, LOCK_NAME)
        os.close(os.open(path, os.O_CREAT | os.O_WRONLY, OTHER_MODE))
        os.chmod(path, OTHER_MODE)
        player.prepare_lock('smartx:Media_Overlay_Converter_Source_CF_24_MONO', self.dir)
        say('mode %o -> %o' % (OTHER_MODE, stat.S_IMODE(os.stat(path).st_mode)))
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), player.LOCK_MODE)

    def _planted(self, make):
        """A file elsewhere at OTHER_MODE (as /etc/shadow would be) and make(target, lock) at the lock's name."""
        target = os.path.join(tempfile.mkdtemp(prefix='elsewhere-'), 'secret')
        os.close(os.open(target, os.O_CREAT | os.O_WRONLY, OTHER_MODE))
        os.chmod(target, OTHER_MODE)
        make(target, os.path.join(self.dir, LOCK_NAME))
        return target

    def _untouched(self, target):
        mode = stat.S_IMODE(os.stat(target).st_mode)
        say('the file behind it: mode %o' % mode)
        self.assertEqual(mode, OTHER_MODE)

    def test_a_symlink_at_the_locks_name_is_not_followed(self):
        target = self._planted(os.symlink)
        with self.assertRaises(OSError) as e:
            player.prepare_lock(DEVICE, self.dir)
        say('symlink to %s: %s' % (target, e.exception))
        self.assertEqual(e.exception.errno, errno.ELOOP)
        self._untouched(target)

    def test_a_hard_link_at_the_locks_name_is_refused(self):
        target = self._planted(os.link)
        with self.assertRaises(player.LockError) as e:
            player.prepare_lock(DEVICE, self.dir)
        say('hard link to %s: %s' % (target, e.exception))
        self._untouched(target)

    def test_a_fifo_at_the_locks_name_is_refused_and_never_waited_on(self):
        fifo = os.path.join(self.dir, LOCK_NAME)
        os.mkfifo(fifo)
        with self.assertRaises(OSError) as e:
            player.prepare_lock(DEVICE, self.dir)
        say('no reader: %s' % e.exception)
        self.assertEqual(e.exception.errno, errno.ENXIO)
        reader = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
        try:
            with self.assertRaises(player.LockError) as e:
                player.prepare_lock(DEVICE, self.dir)
            say('a reader holding it: %s' % e.exception)
        finally:
            os.close(reader)

    def test_refuses_a_device_that_is_not_smartx(self):
        with self.assertRaises(ValueError) as e:
            player.prepare_lock('plughw:0,0', self.dir)
        say(str(e.exception))
        self.assertEqual(os.listdir(self.dir), [])


class OpenPcm(unittest.TestCase):
    def test_opens_for_playback_s16_mono_interleaved_at_the_rate(self):
        alsa = FakeAlsa()
        player.open_pcm(alsa, DEVICE, RATE)
        say('calls: %s' % alsa.calls)
        self.assertEqual(alsa.calls, [
            ('open', DEVICE.encode(), player.SND_PCM_STREAM_PLAYBACK, 0),
            ('set_params', player.SND_PCM_FORMAT_S16_LE, player.SND_PCM_ACCESS_RW_INTERLEAVED, player.CHANNELS, RATE,
             player.SOFT_RESAMPLE, player.LATENCY_US)])

    def test_a_device_that_does_not_open_raises_and_is_not_set_up(self):
        alsa = FakeAlsa(open_error=-errno.ENOENT)
        with self.assertRaises(player.AlsaError) as e:
            player.open_pcm(alsa, DEVICE, RATE)
        say('%s; calls: %s' % (e.exception, alsa.calls))
        self.assertEqual([c[0] for c in alsa.calls], ['open'])

    def test_params_refused_close_the_device_and_raise(self):
        alsa = FakeAlsa(params_error=-errno.EINVAL)
        with self.assertRaises(player.AlsaError) as e:
            player.open_pcm(alsa, DEVICE, RATE)
        say('%s; calls: %s' % (e.exception, [c[0] for c in alsa.calls]))
        self.assertIn('%d Hz' % RATE, str(e.exception))
        self.assertEqual([c[0] for c in alsa.calls], ['open', 'set_params', 'close'])


class Sizes(unittest.TestCase):
    def test_buffer_and_period_as_the_channel_set_them(self):
        self.assertEqual(player.sizes(FakeAlsa(), ctypes.c_void_p()), (BUFFER, PERIOD))


class Ask(unittest.TestCase):
    def test_one_need_line_per_ask(self):
        r, w = os.pipe()
        player.ask(w, BUFFER)
        player.ask(w, PERIOD)
        os.close(w)
        self.assertEqual(asked(r), [BUFFER, PERIOD])


class ReadFrames(unittest.TestCase):
    def test_joins_short_reads_up_to_the_frames_asked(self):
        r, w = os.pipe()
        data = frames_of(10)
        os.write(w, data[:3])
        os.write(w, data[3:])
        os.close(w)
        got = player.read_frames(r, 8)
        say('asked 8 frames of 10 sent in parts of 3 and 17 bytes: got %d bytes' % len(got))
        self.assertEqual(got, data[:16])
        self.assertEqual(player.read_frames(r, 8), data[16:])
        self.assertEqual(player.read_frames(r, 8), b'')

    def test_a_half_frame_at_the_end_is_left_out(self):
        got = player.read_frames(pipe_with(frames_of(2) + b'\x01'), 8)
        say('5 bytes then the end: %d bytes kept' % len(got))
        self.assertEqual(got, frames_of(2))


class Play(unittest.TestCase):
    def play(self, alsa, data):
        out_r, out_w = os.pipe()
        player.play(alsa, ctypes.c_void_p(), PERIOD, pipe_with(data), out_w)
        os.close(out_w)
        return asked(out_r)

    def test_plays_a_period_at_a_time_in_order_and_asks_for_each(self):
        alsa = FakeAlsa()
        data = frames_of(2 * PERIOD + PERIOD // 2)
        need = self.play(alsa, data)
        say('writes: %s; asked for %s' % ([c[1] for c in alsa.calls], need))
        self.assertEqual(alsa.played, data)
        self.assertEqual([c[1] for c in alsa.calls], [PERIOD, PERIOD, PERIOD // 2])
        self.assertEqual(need, [PERIOD, PERIOD, PERIOD // 2])

    def test_an_underrun_drops_that_period_recovers_and_plays_on(self):
        alsa = FakeAlsa(write_errors=[-errno.EPIPE])
        data = frames_of(2 * PERIOD)
        need = self.play(alsa, data)
        say('calls: %s; asked for %s' % (alsa.calls, need))
        self.assertEqual(alsa.calls[:2], [('writei', PERIOD, -errno.EPIPE), ('recover', -errno.EPIPE, player.RECOVER_SILENT)])
        self.assertEqual(alsa.played, data[PERIOD * player.FRAME_BYTES:])
        self.assertEqual(need, [PERIOD, PERIOD])

    def test_a_device_that_does_not_recover_raises(self):
        alsa = FakeAlsa(write_errors=[-LINUX_ESTRPIPE], recover_error=-errno.EIO)
        with self.assertRaises(player.AlsaError) as e:
            self.play(alsa, frames_of(PERIOD))
        say(str(e.exception))
        self.assertIn(os.strerror(errno.EIO), str(e.exception))


class Main(unittest.TestCase):
    """main() as burbles-audiod runs it: stdin and stdout are pipes."""

    def run_main(self, alsa, data, close_stdout=False):
        self.lock_dir = tempfile.mkdtemp(prefix='smartx-')
        out_r, out_w = os.pipe()
        if close_stdout:
            os.close(out_r)
        saved = sys.stdin, sys.stdout, player.load_alsa
        sys.stdin, sys.stdout = os.fdopen(pipe_with(data), 'rb'), os.fdopen(out_w, 'wb')
        player.load_alsa = lambda: alsa
        try:
            code = player.main(['player.py', DEVICE, str(RATE)], self.lock_dir)
        finally:
            sys.stdin.close()
            sys.stdout.close()
            sys.stdin, sys.stdout, player.load_alsa = saved
        return code, [] if close_stdout else asked(out_r)

    def test_asks_for_a_buffer_plays_everything_then_closes_at_the_end_of_stdin(self):
        alsa = FakeAlsa()
        data = frames_of(PERIOD * 2)
        code, need = self.run_main(alsa, data)
        say('exit %d; asked for %s; calls %s' % (code, need, [c[0] for c in alsa.calls]))
        self.assertEqual(code, 0)
        self.assertEqual(need, [BUFFER, PERIOD, PERIOD])
        self.assertEqual(alsa.played, data)
        self.assertEqual(alsa.calls[-1], ('close',))
        self.assertIn(LOCK_NAME, os.listdir(self.lock_dir))

    def test_a_device_that_does_not_open_exits_exit_open(self):
        code, need = self.run_main(FakeAlsa(open_error=-errno.EBUSY), frames_of(PERIOD))
        say('exit %d, asked for %s' % (code, need))
        self.assertEqual((code, need), (player.EXIT_OPEN, []))

    def test_failing_for_good_exits_exit_failed_and_closes(self):
        alsa = FakeAlsa(write_errors=[-errno.EPIPE], recover_error=-errno.EIO)
        code, _ = self.run_main(alsa, frames_of(PERIOD))
        say('exit %d; calls %s' % (code, [c[0] for c in alsa.calls]))
        self.assertEqual(code, player.EXIT_FAILED)
        self.assertEqual(alsa.calls[-1], ('close',))

    def test_the_daemon_gone_ends_it_quietly_and_closes(self):
        alsa = FakeAlsa()
        code, _ = self.run_main(alsa, frames_of(PERIOD), close_stdout=True)
        say('exit %d; calls %s' % (code, [c[0] for c in alsa.calls]))
        self.assertEqual(code, 0)
        self.assertEqual(alsa.calls[-1], ('close',))


if __name__ == '__main__':
    unittest.main(verbosity=2)
