package service

import "tangzhi/internal/errs"

// Data 用 any：mygo 的生成器认不了泛型实例，前端在 shared/types.ts 手写形状。
// 标签必须用 omitzero：JSON v2 的 omitempty 会把空数组 [] 一起省掉。
type Result struct {
	OK     bool   `json:"ok"`
	Data   any    `json:"data,omitzero"`
	Code   int    `json:"code,omitzero"`
	Op     string `json:"op,omitzero"`
	Detail string `json:"detail,omitzero"` // 只放用户看得懂的：相对路径、文件名、数字
}

func ok(data any) Result { return Result{OK: true, Data: data} }

// fail 只收 errs.Code；码只能由后端赋值。
func fail(code errs.Code, op, detail string) Result {
	return Result{Code: int(code), Op: op, Detail: detail}
}

// wrap 是唯一把 error 转成信封的地方；未知错误只给 CodeGeneric，不把系统原文给前端。
func wrap(op string, fn func() (any, error)) Result {
	data, err := fn()
	if err != nil {
		return fail(codeOf(err), op, detailOf(err))
	}
	return ok(data)
}
