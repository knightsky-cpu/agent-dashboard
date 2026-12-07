//go:build linux && !(amd64 || arm64 || riscv64 || loong64 || ppc64le || s390x)

package term

import (
	"fmt"
	"runtime"
	"syscall"
)

func jobControlIgnored(syscall.Signal) (bool, error) {
	// Never query sigaction with an unverified kernel structure or mask size.
	return false, fmt.Errorf("unsupported target linux/%s: job-control signal layout is unverified", runtime.GOARCH)
}
