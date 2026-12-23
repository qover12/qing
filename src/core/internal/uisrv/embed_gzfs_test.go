package uisrv

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"io/fs"
	"reflect"
	"testing"
)

func buildTestGZPack(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var gzBuf bytes.Buffer
	zw := gzip.NewWriter(&gzBuf)
	tw := tar.NewWriter(zw)
	for name, body := range files {
		hdr := &tar.Header{
			Name: name,
			Mode: 0o644,
			Size: int64(len(body)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("write tar header %s: %v", name, err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatalf("write tar body %s: %v", name, err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close gzip: %v", err)
	}
	var out bytes.Buffer
	out.WriteString(embeddedGZMagic)
	var sz [4]byte
	binary.LittleEndian.PutUint32(sz[:], uint32(gzBuf.Len()))
	out.Write(sz[:])
	out.Write(gzBuf.Bytes())
	return out.Bytes()
}

func TestGZArchiveFS_ReadWalkAndSub(t *testing.T) {
	pack := buildTestGZPack(t, map[string]string{
		"index.html":           "<!DOCTYPE html><html></html>",
		"web/js/app_boot.js":   "console.log('ok');",
		"web/i18n/zh-CN.json":  `{"boot.starting":"正在启动…"}`,
		"dist/.gitkeep":        "",
		"dist/app/qr.html":     "<!doctype html>qr",
		"dist/app/assets/q.js": "export default 1;",
	})

	gfs := newGZArchiveFS(pack)

	got, err := gfs.ReadFile("index.html")
	if err != nil || string(got) != "<!DOCTYPE html><html></html>" {
		t.Fatalf("ReadFile(index.html) = (%q, %v)", string(got), err)
	}
	if _, err := gfs.ReadFile("web/i18n/en-XA.json"); err == nil {
		t.Fatal("excluded en-XA.json should not exist in archive")
	}

	var walked []string
	if err := fs.WalkDir(gfs, "web", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			walked = append(walked, p)
		}
		return nil
	}); err != nil {
		t.Fatalf("WalkDir(web): %v", err)
	}
	wantWalk := []string{"web/i18n/zh-CN.json", "web/js/app_boot.js"}
	if !reflect.DeepEqual(walked, wantWalk) {
		t.Fatalf("WalkDir(web) = %v, want %v", walked, wantWalk)
	}

	sub, err := fs.Sub(gfs, "dist")
	if err != nil {
		t.Fatalf("fs.Sub(dist): %v", err)
	}
	qr, err := fs.ReadFile(sub, "app/qr.html")
	if err != nil || string(qr) != "<!doctype html>qr" {
		t.Fatalf("fs.Sub ReadFile(app/qr.html) = (%q, %v)", string(qr), err)
	}
}
