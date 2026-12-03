export interface WorkerThemeConfig {
  darkMode: boolean
  background: string
  surface: string
  surfaceAlt: string
  ink: string
  muted: string
  accent: string
  line: string
  fontFamily: string
}

export interface WorkerSliderSpec {
  label: string
  min: number
  max: number
  step: number
  defaultValue: number
  values: number[]
}

export interface WorkerRenderFrame {
  value: number | null
  stdout: string
  figuresSvg: string[]
  dataframeHtml: string | null
}

export interface WorkerExecutionResult {
  ok: boolean
  frames: WorkerRenderFrame[]
  slider: WorkerSliderSpec | null
  error: string | null
}

export interface PythonWorkerRunRequest {
  id: number
  type: "run"
  code: string
  theme: WorkerThemeConfig
  runtimeBaseUrl: string
}

export interface PythonSandboxRunRequest extends PythonWorkerRunRequest {}
