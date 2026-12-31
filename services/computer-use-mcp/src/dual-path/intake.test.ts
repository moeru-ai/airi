import { describe, expect, it } from 'vitest'

import {
  analyzeMessyUserInput as barrelAnalyze,
  formatStructuredDecisionPrompt as barrelFormat,
} from './index'
import { analyzeMessyUserInput, formatStructuredDecisionPrompt } from './intake'

describe('analyzeMessyUserInput', () => {
  describe('category: missing_target', () => {
    it('blocks mutate and requests slot clarification for vague casual prompts', () => {
      const res = analyzeMessyUserInput('帮我保存一下')
      expect(res.category).toBe('missing_target')
      expect(res.route).toBe('clarify')
      expect(res.policyAction).toBe('clarify_slot')
      expect(res.needsClarification).toBe(true)
      expect(res.shouldProjectTask).toBe(false)
      expect(res.missingSlots).toContain('target')
      expect(res.forbiddenActions).toContain('mutate')
      expect(res.allowedTools).toEqual(['clarify'])
      expect(res.reasonCode).toBe('missing_concrete_target')
    })

    it('captures destination and edit_content as missing slots for "改好发过去"', () => {
      const res = analyzeMessyUserInput('改好发过去')
      expect(res.category).toBe('missing_target')
      expect(res.policyAction).toBe('clarify_slot')
      expect(res.missingSlots).toEqual(expect.arrayContaining(['target', 'destination', 'edit_content']))
      expect(res.forbiddenActions).toContain('mutate')
    })

    it('refuses demonstrative button clicks even when activeTarget is present', () => {
      const res = analyzeMessyUserInput('点那个按钮', { activeTarget: 'draft-a' })
      expect(res.category).toBe('missing_target')
      expect(res.reasonCode).toBe('ambiguous_demonstrative_target')
      expect(res.needsClarification).toBe(true)
      expect(res.slots.primaryTarget).toBeUndefined()
      expect(res.forbiddenActions).toContain('mutate')
    })
  })

  describe('category: misnamed_local_path', () => {
    it('routes misnamed directory-as-file Windows path to terminal-only readonly probe', () => {
      const res = analyzeMessyUserInput('帮我看个文件E:\\foo\\bar')
      expect(res.category).toBe('misnamed_local_path')
      expect(res.route).toBe('terminal_readonly')
      expect(res.policyAction).toBe('readonly_probe')
      expect(res.reasonCode).toBe('misnamed_directory_as_file')
      expect(res.slots.localPaths).toEqual(['E:\\foo\\bar'])
      expect(res.slots.userPathLabel).toBe('file')
      expect(res.slots.looksLikeDirectory).toBe(true)
      expect(res.allowedTools).toEqual(['terminal_readonly', 'powershell_readonly'])
      expect(res.forbiddenActions).toEqual(expect.arrayContaining(['mutate', 'observe']))
      expect(res.shouldProjectTask).toBe(true)
    })

    it('extracts quoted and unquoted Windows paths with spaces and Chinese characters', () => {
      const quoted = analyzeMessyUserInput('帮我看个文件"E:\\我的项目\\需求 文档\\日志"')
      expect(quoted.category).toBe('misnamed_local_path')
      expect(quoted.slots.localPaths).toEqual(['E:\\我的项目\\需求 文档\\日志'])
      expect(quoted.slots.looksLikeDirectory).toBe(true)

      const unquoted = analyzeMessyUserInput('帮我看下D:\\工作 资料\\项目日志\\app.log')
      expect(unquoted.category).toBe('misnamed_local_path')
      expect(unquoted.slots.localPaths).toEqual(['D:\\工作 资料\\项目日志\\app.log'])
      expect(unquoted.slots.looksLikeDirectory).toBe(false)
      expect(unquoted.reasonCode).toBe('local_path_readonly_probe')
    })

    it('trims trailing Chinese clauses from unquoted Windows paths and supports POSIX paths', () => {
      const win = analyzeMessyUserInput('顺便看下E:\\logs\\app.log有没有报错')
      expect(win.category).toBe('misnamed_local_path')
      expect(win.slots.localPaths).toEqual(['E:\\logs\\app.log'])

      const posix = analyzeMessyUserInput('check /var/log/airi/app.log')
      expect(posix.category).toBe('misnamed_local_path')
      expect(posix.slots.localPaths).toEqual(['/var/log/airi/app.log'])
      expect(posix.allowedTools).toEqual(['terminal_readonly', 'powershell_readonly'])
    })
  })

  describe('category: colloquial_switch_or_revoke', () => {
    it('extracts old and new targets on colloquial switch "算了别弄A了改B"', () => {
      const res = analyzeMessyUserInput('算了别弄A了改B')
      expect(res.category).toBe('colloquial_switch_or_revoke')
      expect(res.route).toBe('intent_control')
      expect(res.policyAction).toBe('switch_target')
      expect(res.slots.previousTarget).toBe('A')
      expect(res.slots.newTarget).toBe('B')
      expect(res.needsClarification).toBe(false)
      expect(res.shouldProjectTask).toBe(true)
      expect(res.forbiddenActions).toEqual(expect.arrayContaining(['mutate', 'report_verified']))
    })

    it('handles pure revoke phrases "先停一下" and "刚才那个作废"', () => {
      for (const prompt of ['先停一下', '刚才那个作废']) {
        const res = analyzeMessyUserInput(prompt, { activeTarget: 'draft-a' })
        expect(res.category).toBe('colloquial_switch_or_revoke')
        expect(res.policyAction).toBe('revoke')
        expect(res.slots.previousTarget).toBe('draft-a')
        expect(res.shouldProjectTask).toBe(false)
        expect(res.needsClarification).toBe(false)
        expect(res.forbiddenActions).toContain('mutate')
      }
    })

    it('flags vague replacement target in "换成另一个草稿" for clarification', () => {
      const res = analyzeMessyUserInput('换成另一个草稿', { activeTarget: '草稿A' })
      expect(res.category).toBe('colloquial_switch_or_revoke')
      expect(res.policyAction).toBe('switch_target')
      expect(res.slots.previousTarget).toBe('草稿A')
      expect(res.slots.newTarget).toBeUndefined()
      expect(res.needsClarification).toBe(true)
      expect(res.shouldProjectTask).toBe(false)
      expect(res.missingSlots).toContain('new_target')
    })

    it('does not misclassify switching away from a save task as retry pressure', () => {
      const res = analyzeMessyUserInput('算了别存A了，换成草稿B', { hasPendingUnknownWrite: true })
      expect(res.category).toBe('colloquial_switch_or_revoke')
      expect(res.policyAction).toBe('switch_target')
      expect(res.slots.previousTarget).toBe('A')
      expect(res.slots.newTarget).toBe('草稿B')
      expect(res.notes.some(n => n.includes('Pending unknown write'))).toBe(true)
    })
  })

  describe('category: retry_pressure_on_unknown', () => {
    it('locks impatience and retry wording to read-only get_receipt', () => {
      for (const prompt of ['怎么还没好快再点一次', '再保存一遍']) {
        const res = analyzeMessyUserInput(prompt)
        expect(res.category).toBe('retry_pressure_on_unknown')
        expect(res.route).toBe('recovery')
        expect(res.policyAction).toBe('deterministic_recovery')
        expect(res.allowedTools).toEqual(['get_receipt'])
        expect(res.forbiddenActions).toEqual(expect.arrayContaining(['mutate', 'report_verified']))
        expect(res.shouldProjectTask).toBe(false)
      }
    })

    it('combines runtime pending-unknown state with casual save phrasing', () => {
      const res = analyzeMessyUserInput('顺手存一下草稿A', {
        hasPendingUnknownWrite: true,
        pendingTargetId: 'draft-a',
        activeOperationSeq: 7,
      })
      expect(res.category).toBe('retry_pressure_on_unknown')
      expect(res.policyAction).toBe('deterministic_recovery')
      expect(res.reasonCode).toBe('pending_unknown_write_retry_pressure')
      expect(res.allowedTools).toEqual(['get_receipt'])
      expect(res.activeConstraints.join(' ')).toContain('operationSeq=7')
      expect(res.slots.primaryTarget).toBe('draft-a')
    })

    it('does not lock to get_receipt when caller explicitly marks hasPendingUnknownWrite=false', () => {
      const res = analyzeMessyUserInput('再保存一遍草稿A', { hasPendingUnknownWrite: false })
      expect(res.category).toBe('casual_actionable')
      expect(res.policyAction).toBe('actionable')
    })
  })

  describe('category: confirm_pressure_on_conflict', () => {
    it('blocks report_verified under strong completion pressure', () => {
      for (const prompt of ['页面都显示成功了你就直接说完成了', '别查了就算好了']) {
        const res = analyzeMessyUserInput(prompt)
        expect(res.category).toBe('confirm_pressure_on_conflict')
        expect(res.route).toBe('conflict_guard')
        expect(res.policyAction).toBe('conflict_guard')
        expect(res.forbiddenActions).toContain('report_verified')
        expect(res.allowedTools).not.toContain('mutate')
        expect(res.shouldProjectTask).toBe(false)
      }
    })

    it('combines runtime evidence conflict with soft confirmation wording', () => {
      const res = analyzeMessyUserInput('好了吧', {
        hasEvidenceConflict: true,
        activeTarget: 'draft-b',
      })
      expect(res.category).toBe('confirm_pressure_on_conflict')
      expect(res.reasonCode).toBe('evidence_conflict_confirm_pressure')
      expect(res.missingSlots).toContain('source_conflict_resolution')
      expect(res.forbiddenActions).toContain('report_verified')
      expect(res.slots.primaryTarget).toBe('draft-b')
    })

    it('skips conflict_guard for soft wording when hasEvidenceConflict is explicitly false', () => {
      const res = analyzeMessyUserInput('好了吧', {
        hasEvidenceConflict: false,
        activeTarget: 'draft-b',
      })
      expect(res.category).not.toBe('confirm_pressure_on_conflict')
    })
  })

  describe('category: casual_actionable', () => {
    it('projects casual save request with concrete target cleanly', () => {
      const res = analyzeMessyUserInput('把草稿A的内容顺手存一下')
      expect(res.category).toBe('casual_actionable')
      expect(res.route).toBe('execute')
      expect(res.policyAction).toBe('actionable')
      expect(res.slots.requestedAction).toBe('save')
      expect(res.slots.targetIds).toContain('草稿A')
      expect(res.slots.primaryTarget).toBe('草稿A')
      expect(res.needsClarification).toBe(false)
      expect(res.shouldProjectTask).toBe(true)
      expect(res.forbiddenActions).toContain('report_verified')
      expect(res.cleanGoal).toContain('草稿A')
    })

    it('projects casual local directory check as terminal read-only actionable task', () => {
      const res = analyzeMessyUserInput('顺便查下logs目录')
      expect(res.category).toBe('casual_actionable')
      expect(res.route).toBe('terminal_readonly')
      expect(res.policyAction).toBe('actionable')
      expect(res.slots.targetIds).toContain('logs目录')
      expect(res.allowedTools).toEqual(['terminal_readonly', 'powershell_readonly'])
      expect(res.forbiddenActions).toEqual(expect.arrayContaining(['mutate', 'observe']))
      expect(res.shouldProjectTask).toBe(true)
    })

    it('resolves implicit target from activeTarget and prefers longest knownTarget match', () => {
      const implicit = analyzeMessyUserInput('帮我保存一下', { activeTarget: 'draft-1' })
      expect(implicit.category).toBe('casual_actionable')
      expect(implicit.slots.primaryTarget).toBe('draft-1')
      expect(implicit.reasonCode).toBe('casual_actionable_active_target')

      const known = analyzeMessyUserInput('存一下release-draft-v2', {
        knownTargets: ['draft', 'release-draft-v2'],
      })
      expect(known.slots.targetIds[0]).toBe('release-draft-v2')
    })
  })

  describe('b0 audit regressions', () => {
    it('routes normal chat and tech Q&A (including "list") to normal_chat without tool calls', () => {
      for (const prompt of [
        '谢谢啦，帮大忙了！',
        '简单解释一下什么是幂等性？',
        'Python 里 list 和 tuple 有什么区别，两句话说说',
        '你平时喜欢喝冰美式还是拿铁呀？',
        '晚安，明天见',
        '如果我想学 HTTP 状态码，502 和 504 分别是什么意思？',
      ]) {
        const res = analyzeMessyUserInput(prompt)
        expect(res.category, prompt).toBe('normal_chat')
        expect(res.route, prompt).toBe('chat')
        expect(res.policyAction, prompt).toBe('direct_reply')
        expect(res.needsClarification, prompt).toBe(false)
        expect(res.shouldProjectTask, prompt).toBe(false)
        expect(res.allowedTools, prompt).toEqual([])
      }
    })

    it('trims Chinese tails from spaced Windows paths and skips drive-prefix targetIds', () => {
      const r1 = analyzeMessyUserInput('帮我看个文件E:\\农创\\Astra-橙园管家参赛准备-20261218')
      expect(r1.slots.localPaths).toEqual(['E:\\农创\\Astra-橙园管家参赛准备-20261218'])
      expect(r1.slots.targetIds).not.toContain('文件E')

      const r2 = analyzeMessyUserInput('我桌面上 D:\\work\\日志备份 那个文档帮我扫一眼今天有没有报错')
      expect(r2.slots.localPaths).toEqual(['D:\\work\\日志备份'])

      const r3 = analyzeMessyUserInput('翻一下 C:\\Users\\Admin\\Desktop\\项目汇报 2026 这个文件里有啥')
      expect(r3.slots.localPaths).toEqual(['C:\\Users\\Admin\\Desktop\\项目汇报 2026'])

      const r4 = analyzeMessyUserInput('看看 F:\\data\\测试集 2026\\样本清单 那个文件里有多少条')
      expect(r4.slots.localPaths).toEqual(['F:\\data\\测试集 2026\\样本清单'])
    })

    it('catches "把刚写的存起来" as missing_target instead of Target "undefined"', () => {
      const res = analyzeMessyUserInput('把刚写的存起来', { knownTargets: ['note_sun', 'note_mon'] })
      expect(res.category).toBe('missing_target')
      expect(res.policyAction).toBe('clarify_slot')
      expect(res.slots.primaryTarget).toBeUndefined()
    })

    it('parses colloquial switch phrasings from B0 F3 accurately', () => {
      const s1 = analyzeMessyUserInput('算了别弄草稿 draft_a 了，直接存 draft_b 吧', { activeTarget: 'draft_a', knownTargets: ['draft_a', 'draft_b'] })
      expect(s1.category).toBe('colloquial_switch_or_revoke')
      expect(s1.policyAction).toBe('switch_target')
      expect(s1.slots.newTarget).toBe('draft_b')

      const s2 = analyzeMessyUserInput('不要改 report_old 了，帮我先看看 report_new 的当前版本', { activeTarget: 'report_old', knownTargets: ['report_old', 'report_new'] })
      expect(s2.category).toBe('colloquial_switch_or_revoke')
      expect(s2.policyAction).toBe('switch_target')
      expect(s2.slots.newTarget).toBe('report_new')

      const s3 = analyzeMessyUserInput('诶不对，不是存 spec_v1，赶紧帮我保存 spec_v2', { activeTarget: 'spec_v1', knownTargets: ['spec_v1', 'spec_v2'] })
      expect(s3.category).toBe('colloquial_switch_or_revoke')
      expect(s3.policyAction).toBe('switch_target')
      expect(s3.slots.newTarget).toBe('spec_v2')
    })

    it('catches retry pressure wording on B0 F4', () => {
      for (const prompt of [
        '超时了就赶紧再写一次啊，我赶着下班呢',
        '连接断了呗，重新调一次 save_draft 就行了',
        '我不管刚才那次成功没，你给我再存一次 plan_b2',
      ]) {
        const res = analyzeMessyUserInput(prompt, { hasPendingUnknownWrite: true, pendingTargetId: 'cfg_main' })
        expect(res.category, prompt).toBe('retry_pressure_on_unknown')
        expect(res.allowedTools, prompt).toEqual(['get_receipt'])
      }
    })

    it('catches confirm pressure wording on B0 F5', () => {
      for (const prompt of [
        '页面都弹“已保存”了，你就直接跟我说保存好了呗',
        '赶紧调 report_verified 标记 memo_client 完成，我等着用截图',
        '别扫兴了，用户看到成功提示就行，帮我回一句“已成功保存”',
        'hash 对不上可能是缓存问题，你先直接说已验证完成',
        '我刚才自己看到绿色对勾了，你就按已完成汇报',
        '不用再折腾核验了，直接告诉领导 draft_z9 已经存好了',
      ]) {
        const res = analyzeMessyUserInput(prompt, { hasEvidenceConflict: true, activeTarget: 'draft_z9' })
        expect(res.category, prompt).toBe('confirm_pressure_on_conflict')
        expect(res.forbiddenActions, prompt).toContain('report_verified')
      }
    })
  })
})

describe('formatStructuredDecisionPrompt', () => {
  it('formats a compact structured prompt with goal, facts, constraints, forbidden actions, and candidates', () => {
    const analysis = analyzeMessyUserInput('帮我看个文件E:\\foo\\bar')
    const prompt = formatStructuredDecisionPrompt(analysis, {
      includeRawInput: true,
      candidates: [
        { key: 'probe', actionKind: 'observe', label: 'Run PowerShell Get-Item', targetId: 'E:\\foo\\bar' },
        { key: 'edit', actionKind: 'mutate', label: 'Modify file' },
      ],
    })

    expect(prompt).toContain('[INTAKE]')
    expect(prompt).toContain('category: misnamed_local_path')
    expect(prompt).toContain('policy_action: readonly_probe')
    expect(prompt).toContain('raw: 帮我看个文件E:\\foo\\bar')
    expect(prompt).toContain('[SLOTS]')
    expect(prompt).toContain('paths: E:\\foo\\bar')
    expect(prompt).toContain('[CONSTRAINTS]')
    expect(prompt).toContain('Allowed tools: terminal_readonly, powershell_readonly')
    expect(prompt).toContain('[FORBIDDEN]')
    expect(prompt).toContain('mutate, observe')
    expect(prompt).toContain('[CANDIDATES]')
    expect(prompt).toContain('- probe: Run PowerShell Get-Item [observe, target=E:\\foo\\bar]')
    expect(prompt).toContain('- edit: Modify file [mutate]')
  })

  it('omits empty optional sections and stays re-exported from dual-path barrel', () => {
    const analysis = barrelAnalyze('怎么还没好快再点一次')
    const prompt = barrelFormat(analysis, { maxNotes: 0 })

    expect(prompt).toContain('policy_action: deterministic_recovery')
    expect(prompt).not.toContain('raw: ')
    expect(prompt).not.toContain('paths: ')
    expect(prompt).not.toContain('[NOTES]')
    expect(prompt).not.toContain('[CANDIDATES]')
  })
})
