package uisrv

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"errors"
	"io"
	"io/fs"
	"path"
	"sort"
	"strings"
	"sync"
	"time"
)

// embeddedGZMagic 是发布构建打包内嵌前端资产的帧头标识（16 字节 + 4 字节小端长度 + gzip tar 载荷）。
// 发布校验脚本可直接从 PE 二进制中定位该载荷并解压核验内嵌 index.html 哈希。
const embeddedGZMagic = "QING_GZ_UI_V1\x00\x00\x00"

type gzFileInfo struct {
	name  string
	size  int64
	isDir bool
}

func (fi gzFileInfo) Name() string { return fi.name }
func (fi gzFileInfo) Size() int64  { return fi.size }
func (fi gzFileInfo) Mode() fs.FileMode {
	if fi.isDir {
		return fs.ModeDir | 0o555
	}
	return 0o444
}
func (fi gzFileInfo) ModTime() time.Time { return time.Time{} }
func (fi gzFileInfo) IsDir() bool        { return fi.isDir }
func (fi gzFileInfo) Sys() any           { return nil }

type gzDirEntry struct {
	info gzFileInfo
}

func (e gzDirEntry) Name() string               { return e.info.name }
func (e gzDirEntry) IsDir() bool                { return e.info.isDir }
func (e gzDirEntry) Type() fs.FileMode          { return e.info.Mode().Type() }
func (e gzDirEntry) Info() (fs.FileInfo, error) { return e.info, nil }

type gzMemFile struct {
	info gzFileInfo
	r    *bytes.Reader
}

func (f *gzMemFile) Stat() (fs.FileInfo, error) { return f.info, nil }
func (f *gzMemFile) Read(p []byte) (int, error) { return f.r.Read(p) }
func (f *gzMemFile) Close() error               { return nil }

type gzMemDir struct {
	info    gzFileInfo
	entries []fs.DirEntry
	offset  int
}

func (d *gzMemDir) Stat() (fs.FileInfo, error) { return d.info, nil }
func (d *gzMemDir) Read([]byte) (int, error) {
	return 0, &fs.PathError{Op: "read", Path: d.info.name, Err: fs.ErrInvalid}
}
func (d *gzMemDir) Close() error { return nil }
func (d *gzMemDir) ReadDir(n int) ([]fs.DirEntry, error) {
	if n <= 0 {
		out := d.entries[d.offset:]
		d.offset = len(d.entries)
		return out, nil
	}
	if d.offset >= len(d.entries) {
		return nil, io.EOF
	}
	end := d.offset + n
	if end > len(d.entries) {
		end = len(d.entries)
	}
	out := d.entries[d.offset:end]
	d.offset = end
	return out, nil
}

// gzArchiveFS 是只读的压缩内嵌文件系统：首次读取时才惰性解压 tar.gz，
// 避免在 Go 包 init 阶段或 --prewarm 空跑路径消耗 CPU。
type gzArchiveFS struct {
	raw     []byte
	once    sync.Once
	initErr error
	files   map[string][]byte
	dirs    map[string][]fs.DirEntry
}

func newGZArchiveFS(pack []byte) *gzArchiveFS {
	return &gzArchiveFS{raw: pack}
}

func extractGZPayload(pack []byte) ([]byte, error) {
	const headerLen = len(embeddedGZMagic) + 4
	if len(pack) >= headerLen && string(pack[:len(embeddedGZMagic)]) == embeddedGZMagic {
		n := binary.LittleEndian.Uint32(pack[len(embeddedGZMagic):headerLen])
		if int(n) > len(pack)-headerLen {
			return nil, errors.New("embedded ui pack truncated")
		}
		return pack[headerLen : headerLen+int(n)], nil
	}
	return pack, nil
}

func (g *gzArchiveFS) ensureLoaded() error {
	g.once.Do(func() {
		payload, err := extractGZPayload(g.raw)
		if err != nil {
			g.initErr = err
			return
		}
		zr, err := gzip.NewReader(bytes.NewReader(payload))
		if err != nil {
			g.initErr = err
			return
		}
		defer zr.Close()

		files := make(map[string][]byte)
		dirSet := map[string]map[string]gzFileInfo{".": {}}
		ensureDir := func(dir string) {
			if _, ok := dirSet[dir]; !ok {
				dirSet[dir] = make(map[string]gzFileInfo)
			}
			cur := dir
			for cur != "." && cur != "" {
				parent := path.Dir(cur)
				if _, ok := dirSet[parent]; !ok {
					dirSet[parent] = make(map[string]gzFileInfo)
				}
				base := path.Base(cur)
				dirSet[parent][base] = gzFileInfo{name: base, isDir: true}
				cur = parent
			}
		}

		tr := tar.NewReader(zr)
		for {
			hdr, err := tr.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				g.initErr = err
				return
			}
			clean := strings.TrimPrefix(path.Clean(strings.ReplaceAll(hdr.Name, "\\", "/")), "./")
			if clean == "" || clean == "." || strings.HasPrefix(clean, "..") {
				continue
			}
			if hdr.Typeflag == tar.TypeDir {
				ensureDir(clean)
				continue
			}
			data, err := io.ReadAll(tr)
			if err != nil {
				g.initErr = err
				return
			}
			files[clean] = data
			parent := path.Dir(clean)
			ensureDir(parent)
			dirSet[parent][path.Base(clean)] = gzFileInfo{name: path.Base(clean), size: int64(len(data))}
		}

		dirs := make(map[string][]fs.DirEntry, len(dirSet))
		for d, children := range dirSet {
			names := make([]string, 0, len(children))
			for name := range children {
				names = append(names, name)
			}
			sort.Strings(names)
			entries := make([]fs.DirEntry, 0, len(names))
			for _, name := range names {
				entries = append(entries, gzDirEntry{info: children[name]})
			}
			dirs[d] = entries
		}

		g.files = files
		g.dirs = dirs
		g.raw = nil // 解压完成即释放原始压缩切片引用，避免内存双份驻留。
	})
	return g.initErr
}

func (g *gzArchiveFS) Open(name string) (fs.File, error) {
	if !fs.ValidPath(name) {
		return nil, &fs.PathError{Op: "open", Path: name, Err: fs.ErrInvalid}
	}
	if err := g.ensureLoaded(); err != nil {
		return nil, &fs.PathError{Op: "open", Path: name, Err: err}
	}
	if data, ok := g.files[name]; ok {
		return &gzMemFile{
			info: gzFileInfo{name: path.Base(name), size: int64(len(data))},
			r:    bytes.NewReader(data),
		}, nil
	}
	if entries, ok := g.dirs[name]; ok {
		base := "."
		if name != "." {
			base = path.Base(name)
		}
		return &gzMemDir{
			info:    gzFileInfo{name: base, isDir: true},
			entries: entries,
		}, nil
	}
	return nil, &fs.PathError{Op: "open", Path: name, Err: fs.ErrNotExist}
}

func (g *gzArchiveFS) ReadFile(name string) ([]byte, error) {
	if !fs.ValidPath(name) {
		return nil, &fs.PathError{Op: "read", Path: name, Err: fs.ErrInvalid}
	}
	if err := g.ensureLoaded(); err != nil {
		return nil, &fs.PathError{Op: "read", Path: name, Err: err}
	}
	data, ok := g.files[name]
	if !ok {
		return nil, &fs.PathError{Op: "read", Path: name, Err: fs.ErrNotExist}
	}
	return data, nil
}

func (g *gzArchiveFS) ReadDir(name string) ([]fs.DirEntry, error) {
	if !fs.ValidPath(name) {
		return nil, &fs.PathError{Op: "readdir", Path: name, Err: fs.ErrInvalid}
	}
	if err := g.ensureLoaded(); err != nil {
		return nil, &fs.PathError{Op: "readdir", Path: name, Err: err}
	}
	entries, ok := g.dirs[name]
	if !ok {
		return nil, &fs.PathError{Op: "readdir", Path: name, Err: fs.ErrNotExist}
	}
	out := make([]fs.DirEntry, len(entries))
	copy(out, entries)
	return out, nil
}
