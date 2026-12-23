//go:build !embedgz

package uisrv

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var rawDistFS embed.FS

var distFS fs.FS = rawDistFS
