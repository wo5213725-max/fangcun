import { MessageSquare, Monitor, Plus, Radio, Settings } from "lucide-react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";

export function Dock({ pendingCount }: { pendingCount: number }) {
  const location = useLocation();
  const navigate = useNavigate();
  if (/^\/(?:threads|antigravity|dsh-workspace)\/[^/]+(?:\/|$)/u.test(location.pathname)) return null;
  if (/^\/(?:file-preview|markdown-preview|pair)(?:\/|$)/u.test(location.pathname)) return null;

  const params = new URLSearchParams(location.search);
  const demo = params.get("demo") === "1" || new URLSearchParams(window.location.search).get("demo") === "1";
  const suffix = demo ? "?demo=1" : "";
  const androidDemo = demo && navigator.userAgent.includes("FangcunAndroid/");

  const handleCreate = () => {
    const onCodex = location.pathname.startsWith("/threads");
    const onDsh = location.pathname.startsWith("/dsh-workspace");
    const target = onCodex ? "/threads" : onDsh ? "/dsh-workspace" : "/antigravity";
    const nextParams = new URLSearchParams();
    if (demo) nextParams.set("demo", "1");
    nextParams.set("new", "1");
    navigate(`${target}?${nextParams.toString()}`);
  };

  return (
    <>
      <div className="m2-fade-b" aria-hidden="true" />
      <nav className="m2-dock" aria-label="主导航">
      {androidDemo ? (
        <a href="fangcun://provider/antigravity" className={location.pathname.startsWith("/antigravity") ? "active" : ""}>
          <Monitor size={21} aria-hidden="true" />
          <span>反重力</span>
        </a>
      ) : (
        <NavLink to={`/antigravity${suffix}`}>
          <Monitor size={21} aria-hidden="true" />
          <span>反重力</span>
        </NavLink>
      )}

      <NavLink to={`/threads${suffix}`}>
        <MessageSquare size={21} aria-hidden="true" />
        <span>Codex</span>
      </NavLink>

      <button type="button" className="m2-orb" aria-label="新建会话" onClick={handleCreate}>
        <Plus size={25} strokeWidth={2.3} aria-hidden="true" />
      </button>

      <NavLink to={`/dsh-workspace${suffix}`}>
        <Radio size={21} aria-hidden="true" />
        <span>DSH</span>
      </NavLink>

      <NavLink to={`/settings${suffix}`}>
        <span className="m2-dock-icon">
          <Settings size={21} aria-hidden="true" />
          {pendingCount > 0 ? <b className="tnum">{pendingCount}</b> : null}
        </span>
        <span>设置</span>
      </NavLink>
    </nav>
    </>
  );
}
