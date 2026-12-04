sub init()
    m.firstRun = true
    m.top.observeField("focusedChild", "onFocus")
end sub

sub onFocus()
    if m.top.hasFocus() then m.top.findNode("playButton").setFocus(true)
end sub
