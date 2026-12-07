package term

import (
	"context"
	"io"
	"os/exec"
	"runtime"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

type countedReader struct {
	io.Reader
	count atomic.Int64
}

func (r *countedReader) Read(b []byte) (int, error) { r.count.Add(1); return r.Reader.Read(b) }

func TestTinyWritesCoalesceOnDarwin(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("read coalescing is Darwin-only by rule 12")
	}
	p := fakeProcess(t)
	reader := &countedReader{Reader: p.pair.Master}
	p.source = reader
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", `stty -opost; dd if=/dev/zero bs=4 count=262144 2>/dev/null`)
	cmd.Stdin = p.pair.Slave
	cmd.Stdout = p.pair.Slave
	cmd.Stderr = p.pair.Slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	waited := false
	defer func() {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = syscall.Kill(cmd.Process.Pid, syscall.SIGKILL)
		if !waited {
			_ = cmd.Wait()
		}
	}()
	p.pair.Slave.Close()
	var before, after syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &before); err != nil {
		t.Fatal(err)
	}
	go p.pump()
	n, err := io.Copy(io.Discard, p)
	waitErr := cmd.Wait()
	waited = true
	if err != nil || waitErr != nil || n != 1024*1024 {
		t.Fatalf("tiny flood bytes=%d read=%v child=%v", n, err, waitErr)
	}
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &after); err != nil {
		t.Fatal(err)
	}
	t.Logf("tiny writes: reads=%d total CPU=%dus", reader.count.Load(), cpuTime(after)-cpuTime(before))
	// Both ordinary and race runs separate under 6.2k real reads from
	// at least 24k without coalescing; 15k retains a scheduling margin.
	if reader.count.Load() > 15000 {
		t.Fatal("tiny writes were not coalesced")
	}
}
