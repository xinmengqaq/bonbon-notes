package main

import (
	"time"

	"github.com/egoist/mygo"

	"tangzhi/internal/logx"
	"tangzhi/internal/service"
	_ "tangzhi/locales"
)

const appName = "糖纸"

func main() {
	logx.Init(devBuild())

	// mygo 的 App.Path / App.Name 不需要应用已启动，可以放在 Run 之前。
	appData, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		logx.For(logx.Boot).Fatal("AppData", logx.SysCode(err))
	}
	svc := service.New(appData)

	mygo.Bind(svc)
	mygo.Intercept(service.Bridge)
	// 页面取封面与插图：Windows 上是 http://media.localhost/...，mac/Linux 是 media://localhost/...
	if err := mygo.Protocol.Handle("media", service.MediaHandler(svc)); err != nil {
		logx.For(logx.Boot).Warn("Protocol", logx.SysCode(err))
	}
	mygo.App.SetMenu(nil)
	mygo.App.WhenReady(func() {
		service.Start(svc)
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:           appName,
			Width:           1200,
			Height:          800,
			MinWidth:        900,
			MinHeight:       600,
			BackgroundColor: "#FAF7F4", // 与 ui-kit tokens.css 的 --bg 一致，否则启动会白闪
			// 隐藏系统标题栏和窗口按钮，由页面绘制顶栏与按钮；保留上边缘调整大小、阴影和圆角。
			TitleBarStyle:     mygo.TitleBarHidden,
			TitleBarHeight:    40,
			HideWindowButtons: true,
			// 只让页面右上角的按钮最大化；去掉系统最大化能力后双击拖动区不再切换最大化。
			DisableMaximize: true,
			URL:             "/",
			StateKey:        "main",
		})
		win.OnClose(newCloser(win).handleClose)
	})
	mygo.App.OnQuit(func() {
		service.Stop(svc)
		logx.Flush(2 * time.Second)
	})

	if err := mygo.App.Run(); err != nil {
		logx.For(logx.Boot).Fatal("Run", logx.SysCode(err))
	}
}

// mygo.IsDev() 不可靠：mygo build -debug 的产物也会被当成开发版。判据是打包状态与应用名。
func devBuild() bool {
	return !mygo.App.IsPackaged() || mygo.App.Name() != appName
}
