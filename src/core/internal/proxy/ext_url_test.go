package proxy

import "testing"

func TestWildcardMatchURL(t *testing.T) {
	cases := []struct {
		name    string
		pattern string
		url     string
		want    bool
	}{
		{"前缀-命中", "http://11", "http://11/a/b", true},
		{"前缀-不命中", "http://11", "http://110/a", false},
		{"星号-命中", "http://api.example.com/*", "http://api.example.com/v1/x?y=1", true},
		{"星号-前缀不同", "http://api.example.com/*", "https://api.example.com/v1", false},
		{"星号在中间", "http://a/*/c", "http://a/b/d/c", true},
		{"问号单字符", "http://a/?/c", "http://a/b/c", true},
		{"问号不吃多字符", "http://a/?/c", "http://a/bb/c", false},
		{"大小写不敏感", "HTTP://A.COM/*", "http://a.com/x", true},
		{"空模式", "", "http://a.com/x", false},
		{"空URL", "http://a.com/*", "", false},
		{"纯星号", "*", "http://anything/x", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := wildcardMatchURL(c.pattern, c.url); got != c.want {
				t.Fatalf("wildcardMatchURL(%q, %q) = %v，期望 %v", c.pattern, c.url, got, c.want)
			}
		})
	}
}

func TestExtRuleMatches_URLAndMethod(t *testing.T) {
	rule := &ExtRule{Kind: ExtKindScript, Enabled: true, Method: "POST", URL: "http://api.example.com/*"}
	if !extRuleMatches(rule, makeFlow("1", "POST", "http://api.example.com/v1/login"), phaseRequest) {
		t.Fatal("方法+URL 都命中时应匹配")
	}
	if extRuleMatches(rule, makeFlow("2", "GET", "http://api.example.com/v1/login"), phaseRequest) {
		t.Fatal("方法不匹配时不应命中")
	}
	if extRuleMatches(rule, makeFlow("3", "POST", "http://other.example.com/v1"), phaseRequest) {
		t.Fatal("URL 不匹配时不应命中")
	}
	for _, m := range []string{"", "ANY", "any"} {
		r := &ExtRule{Kind: ExtKindScript, Enabled: true, Method: m, URL: "http://a.com/*"}
		if !extRuleMatches(r, makeFlow("4", "DELETE", "http://a.com/x"), phaseRequest) {
			t.Fatalf("method=%q 应表示不限方法", m)
		}
	}
}

func TestExtRuleMatches_FallsBackToFilter(t *testing.T) {
	legacy := &ExtRule{Kind: ExtKindScript, Enabled: true, Filter: "~d legacy.example.com"}
	if !extRuleMatches(legacy, makeFlow("1", "GET", "http://legacy.example.com/x"), phaseRequest) {
		t.Fatal("URL 为空时应回落到 filter 表达式")
	}
	empty := &ExtRule{Kind: ExtKindScript, Enabled: true}
	if extRuleMatches(empty, makeFlow("2", "GET", "http://b.com/x"), phaseRequest) {
		t.Fatal("URL 与 filter 都为空时必须永不命中")
	}
}

func TestScriptCommand_EnvOverride(t *testing.T) {
	resolved, _, errText := ResolvePython("")
	if resolved == "" || errText != "" {
		t.Skip("环境里没有可用 python，跳过 env 覆盖测试")
	}
	if got, _, err := scriptCommand("python", "a.py", ScriptEnv{Python: resolved}); err != nil || got != resolved {
		t.Fatalf("Python 覆盖失败：%q %v", got, err)
	}
	if _, _, err := scriptCommand("node", "a.js", ScriptEnv{}); err == nil {
		t.Fatal("Node 运行时已被移除，应当返回错误")
	}
	if got, _, err := scriptCommand("auto", "a.py", ScriptEnv{}); err != nil || got != resolved {
		t.Fatalf("auto 应解析为可用 Python，实际 %q %v", got, err)
	}
}
