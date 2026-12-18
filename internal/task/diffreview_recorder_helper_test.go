package task

import (
	"context"

	"ocdeck/internal/application/diffreview"
)

// noopHumanEditRecorder 为 adapter 写回测试提供空记账（不关心人类改动记录的测试使用）。
var noopHumanEditRecorder diffreview.HumanEditRecorder = func(context.Context, []byte, []byte, string) (func() error, error) {
	return func() error { return nil }, nil
}
