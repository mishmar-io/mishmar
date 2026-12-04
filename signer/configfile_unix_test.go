//go:build unix

package signer

import (
	"os"
	"path/filepath"
	"testing"
)

// configFile writes a file with the given mode (chmod'ed, so the umask does
// not change it) and returns its path.
func configFile(t *testing.T, mode os.FileMode) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "agent.json")
	if err := os.WriteFile(path, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestFileWarningQuietForAPrivateFileOfOurs(t *testing.T) {
	if w := FileWarning(configFile(t, 0o600)); w != "" {
		t.Fatalf("warning for a 0600 file of ours: %q", w)
	}
}

func TestFileWarningQuietForAMissingFile(t *testing.T) {
	if w := FileWarning(filepath.Join(t.TempDir(), "agent.json")); w != "" {
		t.Fatalf("warning for a missing file: %q", w)
	}
}

func TestFileWarningNamesTheModeAndTheFix(t *testing.T) {
	for mode, shown := range map[os.FileMode]string{0o644: "0644", 0o660: "0660"} {
		path := configFile(t, mode)
		want := "signer: warning: " + path + " holds this agent's key and its halves of the trading keys, and it can be read or written by other users of this machine (mode " + shown + "). Close it: chmod 600 " + path
		if w := FileWarning(path); w != want {
			t.Fatalf("mode %s:\n got %q\nwant %q", shown, w, want)
		}
	}
}

// Another user's file cannot be made here without root: the sentence is
// checked on made-up owners.
func TestFileWarningTextForAnotherUsersFile(t *testing.T) {
	const path = "/srv/bot/agent.json"
	if w := warningText(path, 0o600, 1001, 1000); w != "signer: warning: /srv/bot/agent.json holds this agent's key and its halves of the trading keys, and it belongs to another user (uid 1001), not the one running the signer (uid 1000). Give the file to the user that runs the signer." {
		t.Fatalf("owner only: %q", w)
	}
	if w := warningText(path, 0o640, 0, 1000); w != "signer: warning: /srv/bot/agent.json holds this agent's key and its halves of the trading keys, and it can be read or written by other users of this machine (mode 0640), and it belongs to another user (uid 0), not the one running the signer (uid 1000). Close it: chmod 600 /srv/bot/agent.json. Give the file to the user that runs the signer." {
		t.Fatalf("both: %q", w)
	}
	for _, owner := range []int{1000, -1} {
		if w := warningText(path, 0o600, owner, 1000); w != "" {
			t.Fatalf("owner %d, 0600: %q", owner, w)
		}
	}
}
