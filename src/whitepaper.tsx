import React from "react"
import ReactDOM from "react-dom/client"
import { V4Guide } from "./V4Guide"
import "./index.css"
import "./v4.css"

// Public whitepaper page: the same text the app shows, with its button leading into the app.
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <div className="minecast-app v4-app"><div className="v4-shell">
      <V4Guide section="top" onClose={() => location.assign("/")} closeLabel="Open MineCast" />
    </div></div>
  </React.StrictMode>
)
