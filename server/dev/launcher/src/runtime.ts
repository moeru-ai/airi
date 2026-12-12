import type { ChildProcess } from 'node:child_process'

import type { LaunchRuntime } from './launcher'

import process from 'node:process'

import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'

import { array, boolean, number, object, optional, parse, string } from 'valibot'

const stateSchema = object({ Status: string(), ExitCode: number(), Health: optional(object({ Status: string() })) })
const modelsSchema = object({ data: array(object({ id: string() })) })
const answerSchema = object({ response: string(), done: boolean() })

export const profile = {
  llm: { baseUrl: 'http://127.0.0.1:11434/v1/', model: 'qwen2.5:0.5b' },
  tts: { baseUrl: 'http://127.0.0.1:8000/v1/', model: 'speaches-ai/piper-ru_RU-irina-medium', voice: 'irina' },
} as const

/** Owns only child processes that this launcher starts. Docker containers and persistent model caches survive its exit. */
export class HostRuntime implements LaunchRuntime {
  private readonly lifetime = new AbortController()
  private readonly children = new Set<ChildProcess>()
  private readonly compose: string[]

  constructor(private readonly root: string) {
    this.compose = ['compose', '-f', resolve(root, 'server/docker-compose.yaml')]
  }

  async start(id: Parameters<LaunchRuntime['start']>[0], detail: (key: string) => void): Promise<void> {
    if (id === 'llm') {
      if (!await this.httpReady('http://127.0.0.1:11434/api/tags')) {
        detail('starting')
        this.child('ollama', ['serve'], { OLLAMA_HOST: '127.0.0.1:11434' })
        await this.wait(() => this.httpReady('http://127.0.0.1:11434/api/tags'))
      }
      const tags = parse(object({ models: array(object({ name: string() })) }), await this.json('http://127.0.0.1:11434/api/tags'))
      if (!tags.models.some(model => model.name === profile.llm.model)) {
        detail('download-model')
        await this.command('ollama', ['pull', profile.llm.model], 20 * 60_000)
      }
      detail('warmup')
      const answer = parse(answerSchema, await this.json('http://127.0.0.1:11434/api/generate', {
        method: 'POST',
        body: JSON.stringify({ model: profile.llm.model, prompt: 'Reply with OK.', stream: false, keep_alive: -1, options: { num_predict: 12 } }),
      }, 120_000))
      if (!answer.done || !answer.response.trim())
        throw new Error('chat')
      return
    }
    if (id === 'tts') {
      await this.ensureTts()
      await this.wait(() => this.httpReady('http://127.0.0.1:8000/health'))
      const models = parse(modelsSchema, await this.json('http://127.0.0.1:8000/v1/models'))
      if (!models.data.some(model => model.id === profile.tts.model)) {
        detail('download-voice')
        await this.installVoice()
      }
      detail('synthesis')
      const response = await this.request('http://127.0.0.1:8000/v1/audio/speech', {
        method: 'POST',
        body: JSON.stringify({ model: profile.tts.model, voice: profile.tts.voice, input: 'Система готова.', response_format: 'wav' }),
      }, 120_000)
      const audio = new Uint8Array(await response.arrayBuffer())
      if (audio.length <= 44 || new TextDecoder().decode(audio.slice(0, 4)) !== 'RIFF')
        throw new Error('audio')
      return
    }
    if (id === 'connection') {
      detail('starting-web')
      if (!await this.httpReady('http://127.0.0.1:5173/')) {
        this.child(process.execPath, [resolve(this.root, 'apps/stage-web/node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5173', '--strictPort'], { VITE_LOCAL_LAUNCHER: 'true' }, resolve(this.root, 'apps/stage-web'))
      }
      await this.wait(() => this.httpReady('http://127.0.0.1:5173/'), 180)
      return
    }
    const container = await this.container(id)
    if (container) {
      const state = await this.state(container)
      if (id === 'rustfs-init' && state.Status === 'exited' && state.ExitCode === 0)
        return
      if (state.Status !== 'running') {
        detail('starting')
        await this.command('docker', ['start', container])
      }
    }
    else {
      detail('creating')
      await this.command('docker', [...this.compose, 'up', '-d', '--no-deps', '--build', id], 20 * 60_000)
    }
    await this.wait(() => this.check(id), 180)
  }

  async check(id: Parameters<LaunchRuntime['check']>[0]): Promise<boolean> {
    if (id === 'llm') {
      const result = parse(object({ models: array(object({ name: string() })) }), await this.json('http://127.0.0.1:11434/api/ps'))
      return result.models.some(model => model.name === profile.llm.model)
    }
    if (id === 'tts') {
      if (!await this.httpReady('http://127.0.0.1:8000/health'))
        return false
      const models = parse(modelsSchema, await this.json('http://127.0.0.1:8000/v1/models'))
      return models.data.some(model => model.id === profile.tts.model)
    }
    if (id === 'connection')
      return this.httpReady('http://127.0.0.1:5173/')
    const container = await this.container(id)
    if (!container)
      return false
    const state = await this.state(container)
    if (id === 'rustfs-init') {
      if (state.Status === 'exited' && state.ExitCode !== 0)
        throw new Error('initializer-failed')
      return state.Status === 'exited' && state.ExitCode === 0
    }
    if (state.Status !== 'running')
      throw new Error('container-stopped')
    if (state.Health) {
      if (state.Health.Status === 'unhealthy')
        throw new Error('container-unhealthy')
      return state.Health.Status === 'healthy'
    }
    if (id === 'rustfs')
      return this.httpReady('http://127.0.0.1:6113/health')
    if (id === 'caddy')
      return this.httpReady('http://127.0.0.1:6112/readyz')
    return false
  }

  /** Terminates only processes created by this runtime. Existing Ollama and web servers remain owned by their original launcher. */
  dispose() {
    this.lifetime.abort()
    for (const child of this.children)
      child.kill('SIGTERM')
    this.children.clear()
  }

  private child(file: string, args: string[], env: NodeJS.ProcessEnv, cwd = this.root) {
    const child = spawn(file, args, { cwd, env: { ...process.env, ...env }, stdio: 'ignore' })
    this.children.add(child)
    child.on('error', () => this.children.delete(child))
    child.on('exit', () => this.children.delete(child))
  }

  private async container(service: string) {
    const id = (await this.command('docker', [...this.compose, 'ps', '-aq', service])).trim()
    if (id && !/^[a-f0-9]+$/.test(id))
      throw new Error('container-identity')
    return id
  }

  private async state(id: string) {
    return parse(stateSchema, JSON.parse(await this.command('docker', ['inspect', '--format', '{{json .State}}', id])))
  }

  private async ensureTts() {
    const ids = await this.command('docker', ['ps', '-aq', '--filter', 'name=^/airi-local-tts$'])
    if (ids.trim()) {
      const state = await this.state('airi-local-tts')
      if (state.Status !== 'running')
        await this.command('docker', ['start', 'airi-local-tts'])
      return
    }
    await this.command('docker', ['run', '-d', '--name', 'airi-local-tts', '--restart', 'unless-stopped', '-p', '127.0.0.1:8000:8000', '-v', 'airi-local-tts-models:/home/ubuntu/.cache/huggingface/hub', '-e', 'ENABLE_UI=false', '-e', 'WHISPER__INFERENCE_DEVICE=cpu', '-e', 'ALLOW_ORIGINS=["http://127.0.0.1:5173","http://localhost:5173"]', 'ghcr.io/speaches-ai/speaches@sha256:21e3df06d842fb7802ab470dd77c25f0e8c0d22950e8d8c6ae886e851af53ef8'], 20 * 60_000)
  }

  private async installVoice() {
    const revision = '22531dbcaa340f4370e1c86027a4794769842fea'
    const directory = await mkdtemp(resolve(tmpdir(), 'airi-voice-'))
    try {
      // Host networking owns downloads. The container consumes only the pinned local HF snapshot.
      for (const file of ['model.onnx', 'config.json', 'README.md']) {
        const response = await this.request(`https://huggingface.co/${profile.tts.model}/resolve/${revision}/${file}`, undefined, 20 * 60_000)
        if (!response.body)
          throw new Error('voice-download-empty')
        await writeFile(resolve(directory, file), new Uint8Array(await response.arrayBuffer()))
      }
      await this.command('docker', ['cp', directory, 'airi-local-tts:/tmp/airi-voice'])
      await this.command('docker', ['exec', 'airi-local-tts', 'python', '-c', [
        'from pathlib import Path',
        'import shutil, sys',
        'from huggingface_hub.constants import HF_HUB_CACHE',
        'repo = Path(HF_HUB_CACHE) / "models--speaches-ai--piper-ru_RU-irina-medium"',
        'snapshot = repo / "snapshots" / sys.argv[1]',
        'snapshot.mkdir(parents=True, exist_ok=True)',
        'for name in ["model.onnx", "config.json", "README.md"]: shutil.copyfile(Path("/tmp/airi-voice") / name, snapshot / name)',
        '(repo / "refs").mkdir(exist_ok=True)',
        '(repo / "refs" / "main").write_text(sys.argv[1])',
        'shutil.rmtree("/tmp/airi-voice")',
      ].join('\n'), revision])
    }
    finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  private command(file: string, args: string[], timeout = 30_000): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(file, args, { cwd: this.root, timeout, signal: this.lifetime.signal, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        // Child stderr can contain environment values and local paths. The page receives only a stable operation code.
        if (error)
          reject(new Error(`${file}-failed`))
        else
          resolve(stdout)
      })
    })
  }

  private async wait(check: () => Promise<boolean>, attempts = 60) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (await check())
        return
      await setTimeout(1000, undefined, { signal: this.lifetime.signal })
    }
    throw new Error('readiness-timeout')
  }

  private async request(url: string, init?: RequestInit, timeout = 5000) {
    const response = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeout)]) })
    if (!response.ok)
      throw new Error('service-response')
    return response
  }

  private async json(url: string, init?: RequestInit, timeout = 5000): Promise<unknown> {
    return (await this.request(url, init, timeout)).json()
  }

  private async httpReady(url: string): Promise<boolean> {
    try {
      const response = await fetch(url, { signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(3000)]), redirect: 'manual' })
      await response.body?.cancel()
      return response.ok
    }
    catch {
      return false
    }
  }
}
