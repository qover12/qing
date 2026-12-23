package proxy

import "strings"

// NormalizeFolderPath 规范化多级文件夹路径：按 "/" 拆分各段、去除首尾空白、丢弃空段后再拼接。
// 根目录返回空字符串 ""。
func NormalizeFolderPath(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	parts := strings.Split(raw, "/")
	cleaned := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			cleaned = append(cleaned, p)
		}
	}
	return strings.Join(cleaned, "/")
}

// EnsureFolderAncestors 规范化文件夹路径列表、按首次出现顺序去重，
// 并确保每个多级路径的所有祖先目录均存在且位于子目录之前。
func EnsureFolderAncestors(folders []string) []string {
	if len(folders) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(folders)*2)
	out := make([]string, 0, len(folders)*2)
	addWithAncestors := func(path string) {
		norm := NormalizeFolderPath(path)
		if norm == "" {
			return
		}
		parts := strings.Split(norm, "/")
		for i := range parts {
			anc := strings.Join(parts[:i+1], "/")
			if _, ok := seen[anc]; ok {
				continue
			}
			seen[anc] = struct{}{}
			out = append(out, anc)
		}
	}
	for _, f := range folders {
		addWithAncestors(f)
	}
	return out
}

// FolderPathIsSameOrDescendant 判断 path 是否等于 ancestor 或位于其子树下。
func FolderPathIsSameOrDescendant(path, ancestor string) bool {
	p := NormalizeFolderPath(path)
	a := NormalizeFolderPath(ancestor)
	if p == "" || a == "" {
		return false
	}
	return p == a || strings.HasPrefix(p, a+"/")
}

// RenameFolderPrefix 将处于 oldPrefix 自身或子树下的路径替换为 newPrefix 前缀。
func RenameFolderPrefix(path, oldPrefix, newPrefix string) string {
	p := NormalizeFolderPath(path)
	oldP := NormalizeFolderPath(oldPrefix)
	newP := NormalizeFolderPath(newPrefix)
	if p == "" || oldP == "" {
		return p
	}
	if p == oldP {
		return newP
	}
	if strings.HasPrefix(p, oldP+"/") {
		suffix := strings.TrimPrefix(p, oldP+"/")
		if newP == "" {
			return suffix
		}
		return newP + "/" + suffix
	}
	return p
}
