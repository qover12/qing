package ai

import (
	"fmt"
	"sort"
	"strings"
)

// QuestionOption 描述交互式提问卡中的单个选项。
type QuestionOption struct {
	Value       string `json:"value"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	Recommended bool   `json:"recommended,omitempty"`
}

// QuestionItem 描述交互式提问卡中的单道题目。
type QuestionItem struct {
	ID          string           `json:"id"`
	Title       string           `json:"title"`
	Subtitle    string           `json:"subtitle,omitempty"`
	Type        string           `json:"type"` // single | multiple | text
	AllowCustom bool             `json:"allowCustom,omitempty"`
	Placeholder string           `json:"placeholder,omitempty"`
	Options     []QuestionOption `json:"options,omitempty"`
}

// PendingQuestion 是持久化到对话记录中的交互式提问表单快照。
type PendingQuestion struct {
	ID        string         `json:"id"`
	Title     string         `json:"title,omitempty"`
	Questions []QuestionItem `json:"questions"`
	CreatedAt string         `json:"createdAt"`
	Status    string         `json:"status,omitempty"` // pending | answered | skipped
	Answers   map[string]any `json:"answers,omitempty"`
}

// NormalizePlanStatus 校验并归一化工作清单五态。
func NormalizePlanStatus(s string) (string, bool) {
	switch strings.TrimSpace(strings.ToLower(s)) {
	case "", "pending":
		return "pending", true
	case "doing":
		return "doing", true
	case "done":
		return "done", true
	case "failed":
		return "failed", true
	case "skipped":
		return "skipped", true
	default:
		return "", false
	}
}

// ValidateQuestion 校验 ask_user 传入的问题表单（1–5 题及合法题型）。
func ValidateQuestion(q *PendingQuestion) error {
	if q == nil || len(q.Questions) == 0 {
		return fmt.Errorf("questions 不能为空")
	}
	if len(q.Questions) > 5 {
		return fmt.Errorf("questions 单次最多 5 题（当前 %d 题）", len(q.Questions))
	}
	for i := range q.Questions {
		item := &q.Questions[i]
		if strings.TrimSpace(item.ID) == "" {
			item.ID = fmt.Sprintf("q%d", i+1)
		}
		if strings.TrimSpace(item.Title) == "" {
			return fmt.Errorf("第 %d 题 title 不能为空", i+1)
		}
		typ := strings.TrimSpace(strings.ToLower(item.Type))
		if typ == "" {
			if len(item.Options) > 0 {
				typ = "single"
			} else {
				typ = "text"
			}
		}
		switch typ {
		case "single", "multiple":
			if len(item.Options) == 0 {
				return fmt.Errorf("第 %d 题为 %s 题型，至少需要 1 个选项", i+1, typ)
			}
			for j := range item.Options {
				opt := &item.Options[j]
				if strings.TrimSpace(opt.Label) == "" && strings.TrimSpace(opt.Value) == "" {
					return fmt.Errorf("第 %d 题第 %d 个选项 label/value 不能同时为空", i+1, j+1)
				}
				if strings.TrimSpace(opt.Value) == "" {
					opt.Value = opt.Label
				}
				if strings.TrimSpace(opt.Label) == "" {
					opt.Label = opt.Value
				}
			}
		case "text":
		default:
			return fmt.Errorf("第 %d 题不支持的题型 %q（仅允许 single|multiple|text）", i+1, item.Type)
		}
		item.Type = typ
	}
	return nil
}

// FormatQuestionResponse 将用户提交/跳过的答复格式化为下一轮续跑消息。
func FormatQuestionResponse(q *PendingQuestion, skipped bool, answers map[string]any) string {
	var b strings.Builder
	if skipped {
		b.WriteString("（用户已跳过上述提问，请按默认/推荐方案继续执行。）")
		return b.String()
	}
	b.WriteString("以下是用户对提问卡片的答复，请据此继续执行：\n")
	if q == nil {
		keys := make([]string, 0, len(answers))
		for k := range answers {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			fmt.Fprintf(&b, "- %s: %s\n", k, formatAnswerValue(answers[k]))
		}
		return b.String()
	}
	for _, item := range q.Questions {
		v, ok := answers[item.ID]
		text := formatAnswerValue(v)
		if !ok || text == "" {
			fmt.Fprintf(&b, "- %s: （未填写 / 按默认）\n", item.Title)
			continue
		}
		fmt.Fprintf(&b, "- %s: %s\n", item.Title, text)
	}
	return b.String()
}

func formatAnswerValue(v any) string {
	if v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case []string:
		parts := make([]string, 0, len(x))
		for _, s := range x {
			if t := strings.TrimSpace(s); t != "" {
				parts = append(parts, t)
			}
		}
		return strings.Join(parts, ", ")
	case []any:
		parts := make([]string, 0, len(x))
		for _, elem := range x {
			if t := formatAnswerValue(elem); t != "" {
				parts = append(parts, t)
			}
		}
		return strings.Join(parts, ", ")
	default:
		return strings.TrimSpace(fmt.Sprint(v))
	}
}
