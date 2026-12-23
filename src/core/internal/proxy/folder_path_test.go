package proxy

import (
	"reflect"
	"testing"
)

func TestNormalizeFolderPath(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{name: "empty", in: "", want: ""},
		{name: "spaces", in: "   ", want: ""},
		{name: "single", in: " API ", want: "API"},
		{name: "nested", in: " /API / v1 // auth/ ", want: "API/v1/auth"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := NormalizeFolderPath(tc.in); got != tc.want {
				t.Fatalf("NormalizeFolderPath(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestEnsureFolderAncestors(t *testing.T) {
	in := []string{"API/v1/auth", "API", "API/v1/auth", "Mock/pay", "  "}
	want := []string{"API", "API/v1", "API/v1/auth", "Mock", "Mock/pay"}
	got := EnsureFolderAncestors(in)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("EnsureFolderAncestors = %v, want %v", got, want)
	}
}

func TestFolderPathIsSameOrDescendant(t *testing.T) {
	if !FolderPathIsSameOrDescendant("API", "API") {
		t.Fatal("same path should match")
	}
	if !FolderPathIsSameOrDescendant("API/v1/auth", "API/v1") {
		t.Fatal("descendant path should match")
	}
	if FolderPathIsSameOrDescendant("API2/v1", "API") {
		t.Fatal("prefix collision API2 should not match API")
	}
}

func TestRenameFolderPrefix(t *testing.T) {
	if got := RenameFolderPrefix("API/v1/auth", "API/v1", "API/v2"); got != "API/v2/auth" {
		t.Fatalf("got %q, want API/v2/auth", got)
	}
	if got := RenameFolderPrefix("API2/v1", "API", "Core"); got != "API2/v1" {
		t.Fatalf("unrelated folder changed: %q", got)
	}
}

func TestGatewayAppendSubfolders(t *testing.T) {
	s := New("127.0.0.1:0", nil)
	added := s.gatewayAppend([]GatewayEntry{
		{ID: "g1", Name: "block", Folder: "Security/L4/Core", Enabled: true},
	}, []string{"Security/Empty/Sub"}, false)
	if added != 1 {
		t.Fatalf("added = %d, want 1", added)
	}
	cfg := s.GatewayConfig()
	wantFolders := []string{"Security", "Security/L4", "Security/L4/Core", "Security/Empty", "Security/Empty/Sub"}
	if !reflect.DeepEqual(cfg.Folders, wantFolders) {
		t.Fatalf("Folders = %v, want %v", cfg.Folders, wantFolders)
	}
}
