//go:build unix

package main

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// signerRunStderr runs "signer run" on the config until its stdin closes and
// returns what it wrote to the process's stderr, where its logger writes.
func signerRunStderr(t *testing.T, path string) string {
	t.Helper()
	f, err := os.Create(filepath.Join(t.TempDir(), "stderr"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	saved := os.Stderr
	os.Stderr = f
	defer func() { os.Stderr = saved }()
	r, w := io.Pipe()
	go func() {
		time.Sleep(300 * time.Millisecond)
		w.Close()
	}()
	if out, err := execute(context.Background(), t, r, 10*time.Second, "signer", "run", "--config", path, "--exit-on-stdin-close"); err != nil {
		t.Fatalf("signer run: %v\n%s", err, out)
	}
	os.Stderr = saved
	got, err := os.ReadFile(f.Name())
	if err != nil {
		t.Fatal(err)
	}
	return string(got)
}

func TestSignerRunWarnsOnceAboutAConfigOthersCanRead(t *testing.T) {
	path := newConfig(t)
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	logged := signerRunStderr(t, path)
	if n := strings.Count(logged, "signer: warning:"); n != 1 {
		t.Fatalf("the warning was logged %d times, want once:\n%s", n, logged)
	}
	for _, want := range []string{path + " holds this agent's key", "(mode 0644)", "chmod 600 " + path} {
		if !strings.Contains(logged, want) {
			t.Fatalf("stderr lacks %q:\n%s", want, logged)
		}
	}
}

func TestSignerRunSaysNothingAboutAPrivateConfig(t *testing.T) {
	path := newConfig(t) // written 0600 by signer init
	logged := signerRunStderr(t, path)
	if strings.Contains(logged, "signer: warning:") {
		t.Fatalf("warning for a 0600 config:\n%s", logged)
	}
	if !strings.Contains(logged, "signer: config loaded") {
		t.Fatalf("stderr is not the signer's log:\n%s", logged)
	}
}
