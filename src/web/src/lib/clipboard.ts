/**
 * 复制到剪贴板。navigator.clipboard 只在 https 或 localhost 下可用，内网用 http://IP 访问时没有它，
 * 退回 execCommand("copy")。打开着模态对话框时，页面其余部分是 inert 的，临时文本框要放进对话框里才能选中。
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 退回旧办法 */
  }
  const host = document.querySelector("dialog[open]") ?? document.body;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "0";
  ta.style.left = "0";
  ta.style.opacity = "0";
  host.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}
