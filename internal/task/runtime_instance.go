package task

// RuntimeInstanceID 返回任务当前存活 runtime 的实例令牌（InstVersion 字符串）；无 runtime 返回空串。
// 仅读内存态并在 rt.mu 下复制，MUST NOT 读取 Registry tombstone（清理后保留，会把已移除实例误报为当前）。
// 调用方只做同 taskID 内等值比较，不解析、不排序。
func (m *Manager) RuntimeInstanceID(taskID string) string {
	rt := m.getRuntime(taskID)
	if rt == nil {
		return ""
	}
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return string(rt.instVersion)
}
