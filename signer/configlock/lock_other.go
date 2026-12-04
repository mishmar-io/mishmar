//go:build !(darwin || linux || freebsd || netbsd || openbsd || dragonfly || windows)

package configlock

import "os"

// openLock opens the lock file read-write, creating it with mode 0600 when
// create is set. There is no O_NOFOLLOW here, so the path is looked at
// first: a symlink or anything else that is not a regular file is refused
// with ErrNotRegular, and the opened file is checked again before a byte is
// written.
func openLock(path string, create bool) (*os.File, error) {
	if nr := notRegular(path); nr != nil {
		return nil, nr
	}
	flags := os.O_RDWR
	if create {
		flags |= os.O_CREATE
	}
	f, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		return nil, err
	}
	return checkRegular(f, path)
}

// No file locking on this platform: every signer gets the lock.
func tryLock(*os.File) (bool, error) { return true, nil }

func unlock(*os.File) error { return nil }
