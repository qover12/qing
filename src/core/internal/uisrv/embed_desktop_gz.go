//go:build !android && embedgz

package uisrv

import (
	_ "embed"
	"io/fs"
	"strings"
)

// 发布构建由构建脚本在镜像目录生成压缩资产包（剔除 en-XA 伪语言测试包）与纯文本路径清单：
// init 阶段仅读取轻量的路径清单，避免在 --prewarm 或磁盘热更命中时触发整包解压。
//
//go:embed embedded_ui.pack
var embeddedUIPack []byte

//go:embed embedded_ui_list.txt
var embeddedUIListText string

var (
	embeddedGZRoot               = newGZArchiveFS(embeddedUIPack)
	uiFS           fs.ReadFileFS = embeddedGZRoot
	distFS         fs.FS         = embeddedGZRoot
)

func listEmbeddedWebAssets() []string {
	var out []string
	for _, line := range strings.Split(embeddedUIListText, "\n") {
		p := strings.TrimSpace(line)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

//go:embed assets/qing-cert-magisk-v1.0.0.zip
var embeddedAndroidCertModuleZip []byte
