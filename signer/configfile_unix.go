//go:build unix

package signer

import (
	"fmt"
	"os"
	"strings"
	"syscall"
)

func fileWarning(path string) string {
	info, err := os.Stat(path)
	if err != nil {
		return ""
	}
	owner := -1
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		owner = int(st.Uid)
	}
	return warningText(path, info.Mode().Perm(), owner, os.Getuid())
}

// warningText is FileWarning's sentence for a file of this mode owned by
// owner (-1: not known), read by the user me.
func warningText(path string, mode os.FileMode, owner, me int) string {
	open := mode&0o077 != 0
	foreign := owner >= 0 && owner != me
	if !open && !foreign {
		return ""
	}
	// Giving a file to another user usually needs root, so no command is
	// offered for that half.
	var wrong, fix []string
	if open {
		wrong = append(wrong, fmt.Sprintf("it can be read or written by other users of this machine (mode %04o)", mode))
		fix = append(fix, "Close it: chmod 600 "+path)
	}
	if foreign {
		wrong = append(wrong, fmt.Sprintf("it belongs to another user (uid %d), not the one running the signer (uid %d)", owner, me))
		fix = append(fix, "Give the file to the user that runs the signer.")
	}
	return fmt.Sprintf("signer: warning: %s holds this agent's key and its halves of the trading keys, and %s. %s",
		path, strings.Join(wrong, ", and "), strings.Join(fix, ". "))
}
