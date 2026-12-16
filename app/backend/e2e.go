//go:build e2e

package main

// 端到端验收用的自动化插件，只在 -tags e2e 构建里编进来。
import _ "github.com/egoist/mygo/plugins/automation"
