import { Link } from "react-router-dom";
import { Empty } from "../components/ui.tsx";

export function NotFound() {
  return (
    <div className="page">
      <Empty title="没有这个页面" icon="?">
        <Link className="btn btn-sm" to="/">
          回到概览
        </Link>
      </Empty>
    </div>
  );
}
