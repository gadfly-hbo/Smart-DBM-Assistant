-- 仅固定标题、操作、标识与期限，拒绝为默认。系统级取消一律拒绝。
on run
	set spaceName to system attribute "DBM_ASK_SPACE"
	set enterpriseName to system attribute "DBM_ASK_ENTERPRISE"
	set actionName to system attribute "DBM_ASK_ACTION"
	set deadlineText to system attribute "DBM_ASK_DEADLINE"
	set choices to {"拒绝", "仅查"}
	if (system attribute "DBM_ASK_SCOPE") is "write" then set choices to {"拒绝", "仅查", "允许维护"}
	set promptText to "企业：" & enterpriseName & return & "目标空间：" & spaceName & return & "操作：" & actionName & return & "有效期限（UTC）：" & deadlineText & return & return & "仅限本次请求。120 秒未选择自动拒绝。仅查不会执行维护操作。"
	try
		set dialogResult to display dialog promptText with title "DBM MCP 本机确认" buttons choices default button "拒绝" cancel button "拒绝" with icon caution giving up after 120
		if gave up of dialogResult then return "TIMEOUT"
		return button returned of dialogResult
	on error number -128
		return "DENIED"
	end try
end run
