import { createRoot } from "react-dom/client";
import { ModuleRegistry, AllCommunityModule } from "ag-grid-community";
import { App } from "./App";
import "./style.css";
ModuleRegistry.registerModules([AllCommunityModule]);
createRoot(document.getElementById("root")!).render(<App />);
