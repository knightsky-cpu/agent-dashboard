//go:build linux && !(amd64 || arm64 || riscv64 || loong64 || ppc64le || s390x)

package term

import (
	"context"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestUnsupportedLinuxStartFailsClosed(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	for attempt := 0; attempt < 2; attempt++ {
		p, err := Start(ctx, []string{"/bin/sh", "-c", "exit 0"}, Options{Rows: 24, Cols: 80})
		if p != nil {
			guardProcess(t, p)
		}
		if p != nil || err == nil || !strings.Contains(err.Error(), "unsupported target linux/"+runtime.GOARCH) {
			t.Fatalf("unsupported Linux Start did not fail closed: process=%v error=%v", p != nil, err)
		}
	}
}
