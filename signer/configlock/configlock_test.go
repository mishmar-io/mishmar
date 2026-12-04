package configlock

import (
	"bufio"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSecondHolderRefusedUntilClose(t *testing.T) {
	config := filepath.Join(t.TempDir(), "agent.json")
	first, err := Acquire(config)
	if err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(Path(config)); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("lock file: %v %v", fi, err)
	}

	_, err = Acquire(config)
	var locked *LockedError
	if !errors.As(err, &locked) {
		t.Fatalf("second Acquire: %v, want a LockedError", err)
	}
	if locked.PID != os.Getpid() || locked.Config != config {
		t.Fatalf("LockedError %+v, want pid %d", locked, os.Getpid())
	}
	if msg := err.Error(); !strings.Contains(msg, config) || !strings.Contains(msg, "Signer.connect") {
		t.Fatalf("message %q", msg)
	}
	if pid, held, err := Holder(config); err != nil || !held || pid != os.Getpid() {
		t.Fatalf("Holder = %d %v %v", pid, held, err)
	}

	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	if _, held, err := Holder(config); err != nil || held {
		t.Fatalf("Holder after Close: held %v, %v", held, err)
	}
	again, err := Acquire(config)
	if err != nil {
		t.Fatalf("Acquire after Close: %v", err)
	}
	again.Close()
}

func TestHolderOfAConfigNeverLocked(t *testing.T) {
	if _, held, err := Holder(filepath.Join(t.TempDir(), "agent.json")); err != nil || held {
		t.Fatalf("held %v, %v", held, err)
	}
}

// The lock goes with the process that held it, however it ends.
func TestReleasedWhenTheHolderIsKilled(t *testing.T) {
	config := filepath.Join(t.TempDir(), "agent.json")
	cmd := exec.Command(os.Args[0], "-test.run=TestHelperHoldsTheLock")
	cmd.Env = append(os.Environ(), "CONFIGLOCK_HELPER="+config)
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	line, err := bufio.NewReader(out).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "locked" {
		t.Fatalf("helper said %q, %v", line, err)
	}
	if _, err := Acquire(config); !errors.As(err, new(*LockedError)) {
		t.Fatalf("Acquire while the helper holds it: %v", err)
	} else if pid, _, _ := Holder(config); pid != cmd.Process.Pid {
		t.Fatalf("holder pid %d, want the helper's %d", pid, cmd.Process.Pid)
	}

	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	deadline := time.Now().Add(5 * time.Second)
	for {
		l, err := Acquire(config)
		if err == nil {
			l.Close()
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("still locked after the holder died: %v", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestHelperHoldsTheLock(t *testing.T) {
	config := os.Getenv("CONFIGLOCK_HELPER")
	if config == "" {
		t.Skip("helper process for TestReleasedWhenTheHolderIsKilled")
	}
	if _, err := Acquire(config); err != nil {
		os.Stdout.WriteString("error " + err.Error() + "\n")
		os.Exit(1)
	}
	os.Stdout.WriteString("locked\n")
	time.Sleep(time.Minute)
	os.Exit(0)
}

// symlinkLock puts a symlink at config's lock path pointing at a file of its
// own that holds "keep", and returns the config and the target.
func symlinkLock(t *testing.T) (config, target string) {
	t.Helper()
	dir := t.TempDir()
	config = filepath.Join(dir, "agent.json")
	target = filepath.Join(t.TempDir(), "elsewhere")
	if err := os.WriteFile(target, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, Path(config)); err != nil {
		t.Skipf("no symlinks here: %v", err)
	}
	return config, target
}

func wantNotRegular(t *testing.T, err error, config string) {
	t.Helper()
	if !errors.Is(err, ErrNotRegular) {
		t.Fatalf("err %v, want ErrNotRegular", err)
	}
	want := "signer: the lock file " + Path(config) + " is not a regular file (a symlink or something else is in its place): remove it and start the signer again"
	if err.Error() != want {
		t.Fatalf("message %q, want %q", err, want)
	}
}

func wantUntouched(t *testing.T, target string) {
	t.Helper()
	if got, err := os.ReadFile(target); err != nil || string(got) != "keep" {
		t.Fatalf("the symlink's target now holds %q (%v), want \"keep\"", got, err)
	}
}

func TestAcquireRefusesASymlinkAndLeavesItsTarget(t *testing.T) {
	config, target := symlinkLock(t)
	l, err := Acquire(config)
	if err == nil {
		l.Close()
	}
	wantNotRegular(t, err, config)
	wantUntouched(t, target)
	if fi, err := os.Lstat(Path(config)); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("the symlink is gone or replaced: %v %v", fi, err)
	}
}

func TestAcquireRefusesASymlinkToNothingAndCreatesNothing(t *testing.T) {
	config := filepath.Join(t.TempDir(), "agent.json")
	target := filepath.Join(t.TempDir(), "not-there")
	if err := os.Symlink(target, Path(config)); err != nil {
		t.Skipf("no symlinks here: %v", err)
	}
	l, err := Acquire(config)
	if err == nil {
		l.Close()
	}
	wantNotRegular(t, err, config)
	if _, err := os.Lstat(target); !os.IsNotExist(err) {
		t.Fatalf("Acquire created the symlink's target: %v", err)
	}
}

func TestAcquireRefusesADirectory(t *testing.T) {
	config := filepath.Join(t.TempDir(), "agent.json")
	if err := os.Mkdir(Path(config), 0o700); err != nil {
		t.Fatal(err)
	}
	l, err := Acquire(config)
	if err == nil {
		l.Close()
	}
	wantNotRegular(t, err, config)
}

func TestHolderRefusesASymlinkAndLeavesItsTarget(t *testing.T) {
	config, target := symlinkLock(t)
	pid, held, err := Holder(config)
	if held || pid != 0 {
		t.Fatalf("Holder = %d %v through a symlink", pid, held)
	}
	wantNotRegular(t, err, config)
	wantUntouched(t, target)
}
