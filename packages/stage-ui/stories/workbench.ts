import './styles/workbench.css'

// NOTICE:
// Histoire defaults to a fixed viewport even for stories with intrinsic content.
// The workbench has no project setting for this choice in beta.7.
// See histoire-app/src/app/stores/canvas-preferences.ts.
// Remove this default when Histoire supports it in the project config.
const canvasKey = '_histoire-ui-canvas'
try {
  if (localStorage.getItem(canvasKey) === null)
    localStorage.setItem(canvasKey, JSON.stringify({ autoFitContent: true }))
}
catch {
  // Browsers that block storage keep Histoire's default viewport.
}
