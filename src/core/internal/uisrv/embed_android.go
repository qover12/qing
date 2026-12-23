//go:build android

package uisrv

import (
	"embed"
	"io/fs"
)

// Android 嵌入式内核不渲染桌面 WebView2 网页，剥离桌面端前端静态资源与字体，显著缩小 libqingcore.so 体积。
var rawUIFS embed.FS

var uiFS fs.ReadFileFS = rawUIFS

func listEmbeddedWebAssets() []string { return nil }

// Android 原生层直接从 APK assets 读取证书模块，不重复内嵌进 Go .so。
var embeddedAndroidCertModuleZip []byte
