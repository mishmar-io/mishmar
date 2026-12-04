//go:build darwin || linux || freebsd || netbsd || openbsd || dragonfly

package configlock

import (
	"errors"
	"os"
	"syscall"
)

// openLock opens the lock file read-write, creating it with mode 0600 when
// create is set, never through a symlink (O_NOFOLLOW), and refuses anything
// that is not a regular file before a byte is written. A symlink fails at
// the open (ELOOP on Linux and macOS, another errno on some BSDs) and a
// directory with EISDIR: both are told as ErrNotRegular.
func openLock(path string, create bool) (*os.File, error) {
	flags := os.O_RDWR | syscall.O_NOFOLLOW
	if create {
		flags |= os.O_CREATE
	}
	f, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		if nr := notRegular(path); nr != nil {
			return nil, nr
		}
		return nil, err
	}
	return checkRegular(f, path)
}

// tryLock takes an exclusive flock without waiting; false when another
// process holds it. A flock is the open file's, so it goes when the process does.
func tryLock(f *os.File) (bool, error) {
	err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
		return false, nil
	}
	return false, err
}

func unlock(f *os.File) error {
	return syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
}
