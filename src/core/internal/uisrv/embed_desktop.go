//go:build !android && !embedgz

package uisrv

import (
	"embed"
	"io/fs"
)

//go:embed index.html favicon.ico qrcode.min.js mobile_cert.html style.css editor.bundle.js hljs.bundle.js detail.css detail.js rest.css rest.js web
var rawUIFS embed.FS

var uiFS fs.ReadFileFS = rawUIFS

func listEmbeddedWebAssets() []string {
	var out []string
	_ = fs.WalkDir(rawUIFS, "web", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		out = append(out, p)
		return nil
	})
	return out
}

//go:embed assets/qing-cert-magisk-v1.0.0.zip
var embeddedAndroidCertModuleZip []byte
