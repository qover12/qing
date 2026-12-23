package ai

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseSkillFrontmatter(t *testing.T) {
	raw := "---\nname: My-Skill\ndescription: \"测试技能描述\"\n---\n\n# 正文标题\n\n步骤说明"
	name, desc, body := ParseSkillFrontmatter(raw)
	if name != "My-Skill" || desc != "测试技能描述" || !strings.HasPrefix(body, "# 正文标题") {
		t.Fatalf("解析结果不符合预期: name=%q desc=%q body=%q", name, desc, body)
	}
}

func TestScanSkillsPriorityAndReadAux(t *testing.T) {
	workDir := t.TempDir()
	cfgDir := t.TempDir()

	writeSkill := func(root, dirName, content string) string {
		dir := filepath.Join(root, dirName)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	writeSkill(filepath.Join(workDir, ".trae", "skills"), "api-diagnose", "---\nname: api-diagnose\ndescription: compat\n---\ncompat body")
	writeSkill(filepath.Join(cfgDir, "skills"), "api-diagnose", "---\nname: api-diagnose\ndescription: user\n---\nuser body")
	wsDir := writeSkill(filepath.Join(workDir, ".qing", "skills"), "api-diagnose", "---\nname: api-diagnose\ndescription: workspace\n---\nworkspace body")
	if err := os.MkdirAll(filepath.Join(wsDir, "refs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "refs", "checklist.md"), []byte("AUX_OK"), 0o644); err != nil {
		t.Fatal(err)
	}

	skills, _ := ScanSkills(workDir, cfgDir, []string{"mock-gen"})
	var gotDiag, gotMock *SkillInfo
	for i := range skills {
		if skills[i].ID == "api-diagnose" {
			gotDiag = &skills[i]
		}
		if skills[i].ID == "mock-gen" {
			gotMock = &skills[i]
		}
	}
	if gotDiag == nil || gotDiag.Source != SkillSourceWorkspace || gotDiag.Description != "workspace" {
		t.Fatalf("优先级覆盖失败: %+v", gotDiag)
	}
	if gotMock == nil || gotMock.Enabled {
		t.Fatalf("禁用列表未生效: %+v", gotMock)
	}

	tool := ReadSkillTool(workDir, cfgDir, func() []string { return []string{"mock-gen"} })
	out, err := tool.Run(context.Background(), json.RawMessage(`{"name":"api-diagnose","file":"refs/checklist.md"}`))
	if err != nil || !strings.Contains(out, "AUX_OK") {
		t.Fatalf("读取同目录附属文件失败: err=%v out=%q", err, out)
	}
	if _, err := tool.Run(context.Background(), json.RawMessage(`{"name":"api-diagnose","file":"../secret.txt"}`)); err == nil {
		t.Fatal("路径穿越 ../ 必须被拒绝")
	}
	if _, err := tool.Run(context.Background(), json.RawMessage(`{"name":"api-diagnose","file":"/etc/passwd"}`)); err == nil {
		t.Fatal("绝对路径必须被拒绝")
	}
	if _, err := tool.Run(context.Background(), json.RawMessage(`{"name":"mock-gen"}`)); err == nil {
		t.Fatal("已禁用技能不应允许读取")
	}
}

func TestConfigDisabledSkillsUpdate(t *testing.T) {
	s := NewStoreInDir(t.TempDir())
	in, err := DecodeUpdate([]byte(`{"disabledSkills":["Mock-Gen","mock-gen","security-audit"]}`))
	if err != nil {
		t.Fatalf("DecodeUpdate: %v", err)
	}
	snap, err := s.Update(in)
	if err != nil {
		t.Fatalf("Update: %v", err)
	}
	if len(snap.DisabledSkills) != 2 || snap.DisabledSkills[0] != "mock-gen" || snap.DisabledSkills[1] != "security-audit" {
		t.Fatalf("disabledSkills 归一化结果不对: %+v", snap.DisabledSkills)
	}
}

func TestValidateQuestion(t *testing.T) {
	if err := ValidateQuestion(&PendingQuestion{}); err == nil {
		t.Fatal("空 questions 应报错")
	}
	tooMany := make([]QuestionItem, 6)
	for i := range tooMany {
		tooMany[i] = QuestionItem{Title: "q", Type: "text"}
	}
	if err := ValidateQuestion(&PendingQuestion{Questions: tooMany}); err == nil {
		t.Fatal("超过 5 题应报错")
	}
	q := &PendingQuestion{
		Questions: []QuestionItem{
			{Title: "选择方案", Type: "single", Options: []QuestionOption{{Label: "方案 A", Recommended: true}}},
		},
	}
	if err := ValidateQuestion(q); err != nil {
		t.Fatalf("合法问题校验失败: %v", err)
	}
	if q.Questions[0].ID != "q1" || q.Questions[0].Options[0].Value != "方案 A" {
		t.Fatalf("默认值补全失败: %+v", q.Questions[0])
	}
}
