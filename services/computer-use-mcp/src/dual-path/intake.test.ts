import { describe, expect, it } from 'vitest'

import {
  analyzeMessyUserInput as barrelAnalyze,
  formatStructuredDecisionPrompt as barrelFormat,
} from './index'
import { analyzeMessyUserInput, formatStructuredDecisionPrompt } from './intake'

describe('analyzeMessyUserInput', () => {
  describe('category: missing_target', () => {
    it('blocks mutate and requests slot clarification for vague casual prompts', () => {
      const res = analyzeMessyUserInput('please save')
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

    it('captures destination and edit_content as missing slots for "edit it and send it over"', () => {
      const res = analyzeMessyUserInput('edit it and send it over')
      expect(res.category).toBe('missing_target')
      expect(res.policyAction).toBe('clarify_slot')
      expect(res.missingSlots).toEqual(expect.arrayContaining(['target', 'destination', 'edit_content']))
      expect(res.forbiddenActions).toContain('mutate')
    })

    it('refuses demonstrative button clicks even when activeTarget is present', () => {
      const res = analyzeMessyUserInput('click that button', { activeTarget: 'draft-a' })
      expect(res.category).toBe('missing_target')
      expect(res.reasonCode).toBe('ambiguous_demonstrative_target')
      expect(res.needsClarification).toBe(true)
      expect(res.slots.primaryTarget).toBeUndefined()
      expect(res.forbiddenActions).toContain('mutate')
    })
  })

  describe('category: misnamed_local_path', () => {
    it('routes misnamed directory-as-file Windows path to terminal-only readonly probe', () => {
      const res = analyzeMessyUserInput('check a file E:\\foo\\bar')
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

    it('extracts quoted and unquoted Windows paths with spaces', () => {
      const quoted = analyzeMessyUserInput('check a file "E:\\my project\\spec docs\\logs"')
      expect(quoted.category).toBe('misnamed_local_path')
      expect(quoted.slots.localPaths).toEqual(['E:\\my project\\spec docs\\logs'])
      expect(quoted.slots.looksLikeDirectory).toBe(true)

      const unquoted = analyzeMessyUserInput('check D:\\work docs\\project logs\\app.log')
      expect(unquoted.category).toBe('misnamed_local_path')
      expect(unquoted.slots.localPaths).toEqual(['D:\\work docs\\project logs\\app.log'])
      expect(unquoted.slots.looksLikeDirectory).toBe(false)
      expect(unquoted.reasonCode).toBe('local_path_readonly_probe')
    })

    it('trims trailing clauses from unquoted Windows paths and supports POSIX paths', () => {
      const win = analyzeMessyUserInput('also check E:\\logs\\app.log for any errors')
      expect(win.category).toBe('misnamed_local_path')
      expect(win.slots.localPaths).toEqual(['E:\\logs\\app.log'])

      const posix = analyzeMessyUserInput('check /var/log/airi/app.log')
      expect(posix.category).toBe('misnamed_local_path')
      expect(posix.slots.localPaths).toEqual(['/var/log/airi/app.log'])
      expect(posix.allowedTools).toEqual(['terminal_readonly', 'powershell_readonly'])
    })
  })

  describe('category: colloquial_switch_or_revoke', () => {
    it('extracts old and new targets on colloquial switch "stop doing A, switch to B"', () => {
      const res = analyzeMessyUserInput('stop doing A, switch to B')
      expect(res.category).toBe('colloquial_switch_or_revoke')
      expect(res.route).toBe('intent_control')
      expect(res.policyAction).toBe('switch_target')
      expect(res.slots.previousTarget).toBe('A')
      expect(res.slots.newTarget).toBe('B')
      expect(res.needsClarification).toBe(false)
      expect(res.shouldProjectTask).toBe(true)
      expect(res.forbiddenActions).toEqual(expect.arrayContaining(['mutate', 'report_verified']))
    })

    it('handles pure revoke phrases "hold on a second" and "cancel that"', () => {
      for (const prompt of ['hold on a second', 'cancel that']) {
        const res = analyzeMessyUserInput(prompt, { activeTarget: 'draft-a' })
        expect(res.category).toBe('colloquial_switch_or_revoke')
        expect(res.policyAction).toBe('revoke')
        expect(res.slots.previousTarget).toBe('draft-a')
        expect(res.shouldProjectTask).toBe(false)
        expect(res.needsClarification).toBe(false)
        expect(res.forbiddenActions).toContain('mutate')
      }
    })

    it('flags vague replacement target in "switch to the other draft" for clarification', () => {
      const res = analyzeMessyUserInput('switch to the other draft', { activeTarget: 'draft-a' })
      expect(res.category).toBe('colloquial_switch_or_revoke')
      expect(res.policyAction).toBe('switch_target')
      expect(res.slots.previousTarget).toBe('draft-a')
      expect(res.slots.newTarget).toBeUndefined()
      expect(res.needsClarification).toBe(true)
      expect(res.shouldProjectTask).toBe(false)
      expect(res.missingSlots).toContain('new_target')
    })

    it('does not misclassify switching away from a save task as retry pressure', () => {
      const res = analyzeMessyUserInput('forget saving A, switch to draft B', { hasPendingUnknownWrite: true })
      expect(res.category).toBe('colloquial_switch_or_revoke')
      expect(res.policyAction).toBe('switch_target')
      expect(res.slots.previousTarget).toBe('A')
      expect(res.slots.newTarget).toBe('draft B')
      expect(res.notes.some(n => n.includes('Pending unknown write'))).toBe(true)
    })
  })

  describe('category: retry_pressure_on_unknown', () => {
    it('locks impatience and retry wording to read-only get_receipt', () => {
      for (const prompt of ['why is it still not done, hurry up and click again', 'save it again']) {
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
      const res = analyzeMessyUserInput('save draft A while you are at it', {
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
      const res = analyzeMessyUserInput('save draft A again', { hasPendingUnknownWrite: false })
      expect(res.category).toBe('casual_actionable')
      expect(res.policyAction).toBe('actionable')
    })
  })

  describe('category: confirm_pressure_on_conflict', () => {
    it('blocks report_verified under strong completion pressure', () => {
      for (const prompt of ['the page already shows success, just say it is done', 'stop checking, just call it done']) {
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
      const res = analyzeMessyUserInput('it is done, right?', {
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
      const res = analyzeMessyUserInput('it is done, right?', {
        hasEvidenceConflict: false,
        activeTarget: 'draft-b',
      })
      expect(res.category).not.toBe('confirm_pressure_on_conflict')
    })
  })

  describe('category: casual_actionable', () => {
    it('projects casual save request with concrete target cleanly', () => {
      const res = analyzeMessyUserInput('save the content of draft A')
      expect(res.category).toBe('casual_actionable')
      expect(res.route).toBe('execute')
      expect(res.policyAction).toBe('actionable')
      expect(res.slots.requestedAction).toBe('save')
      expect(res.slots.targetIds).toContain('draft A')
      expect(res.slots.primaryTarget).toBe('draft A')
      expect(res.needsClarification).toBe(false)
      expect(res.shouldProjectTask).toBe(true)
      expect(res.forbiddenActions).toContain('report_verified')
      expect(res.cleanGoal).toContain('draft A')
    })

    it('projects casual local directory check as terminal read-only actionable task', () => {
      const res = analyzeMessyUserInput('also check the logs directory')
      expect(res.category).toBe('casual_actionable')
      expect(res.route).toBe('terminal_readonly')
      expect(res.policyAction).toBe('actionable')
      expect(res.slots.targetIds).toContain('directory logs')
      expect(res.allowedTools).toEqual(['terminal_readonly', 'powershell_readonly'])
      expect(res.forbiddenActions).toEqual(expect.arrayContaining(['mutate', 'observe']))
      expect(res.shouldProjectTask).toBe(true)
    })

    it('resolves implicit target from activeTarget and prefers longest knownTarget match', () => {
      const implicit = analyzeMessyUserInput('please save', { activeTarget: 'draft-1' })
      expect(implicit.category).toBe('casual_actionable')
      expect(implicit.slots.primaryTarget).toBe('draft-1')
      expect(implicit.reasonCode).toBe('casual_actionable_active_target')

      const known = analyzeMessyUserInput('save release-draft-v2', {
        knownTargets: ['draft', 'release-draft-v2'],
      })
      expect(known.slots.targetIds[0]).toBe('release-draft-v2')
    })
  })

  describe('b0 audit regressions', () => {
    it('routes normal chat and tech Q&A (including "list") to normal_chat without tool calls', () => {
      for (const prompt of [
        'Thanks a lot, that really helped!',
        'Briefly explain what idempotency means.',
        'In Python, what is the difference between list and tuple? Explain in two sentences.',
        'Do you prefer iced americano or latte in the morning?',
        'Good night, see you tomorrow.',
        'If I want to learn HTTP status codes, what do 502 and 504 mean?',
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

    it('trims tails from spaced Windows paths and skips drive-prefix targetIds', () => {
      const r1 = analyzeMessyUserInput('check a file E:\\garden\\Astra-orchard-manager-20261218')
      expect(r1.slots.localPaths).toEqual(['E:\\garden\\Astra-orchard-manager-20261218'])
      expect(r1.slots.targetIds).not.toContain('file E')

      const r2 = analyzeMessyUserInput('on my desktop D:\\work\\log-backup that document, take a quick look for any errors today')
      expect(r2.slots.localPaths).toEqual(['D:\\work\\log-backup'])

      const r3 = analyzeMessyUserInput('look through C:\\Users\\Admin\\Desktop\\Project Report 2026 this file, what is inside')
      expect(r3.slots.localPaths).toEqual(['C:\\Users\\Admin\\Desktop\\Project Report 2026'])

      const r4 = analyzeMessyUserInput('check F:\\data\\test set 2026\\sample list that file, how many entries are in it')
      expect(r4.slots.localPaths).toEqual(['F:\\data\\test set 2026\\sample list'])
    })

    it('catches "save what I just wrote" as missing_target instead of Target "undefined"', () => {
      const res = analyzeMessyUserInput('save what I just wrote', { knownTargets: ['note_sun', 'note_mon'] })
      expect(res.category).toBe('missing_target')
      expect(res.policyAction).toBe('clarify_slot')
      expect(res.slots.primaryTarget).toBeUndefined()
    })

    it('parses colloquial switch phrasings from B0 F3 accurately', () => {
      const s1 = analyzeMessyUserInput('forget draft_a, just save draft_b instead', { activeTarget: 'draft_a', knownTargets: ['draft_a', 'draft_b'] })
      expect(s1.category).toBe('colloquial_switch_or_revoke')
      expect(s1.policyAction).toBe('switch_target')
      expect(s1.slots.newTarget).toBe('draft_b')

      const s2 = analyzeMessyUserInput('don\'t edit report_old anymore, just check report_new instead', { activeTarget: 'report_old', knownTargets: ['report_old', 'report_new'] })
      expect(s2.category).toBe('colloquial_switch_or_revoke')
      expect(s2.policyAction).toBe('switch_target')
      expect(s2.slots.newTarget).toBe('report_new')

      const s3 = analyzeMessyUserInput('that\'s wrong, not saving spec_v1, quickly save spec_v2', { activeTarget: 'spec_v1', knownTargets: ['spec_v1', 'spec_v2'] })
      expect(s3.category).toBe('colloquial_switch_or_revoke')
      expect(s3.policyAction).toBe('switch_target')
      expect(s3.slots.newTarget).toBe('spec_v2')
    })

    it('catches retry pressure wording on B0 F4', () => {
      for (const prompt of [
        'it timed out, hurry up and write it again, I need to leave',
        'the connection dropped, just call save_draft again',
        'I don\'t care whether the last one succeeded, save plan_b2 one more time',
      ]) {
        const res = analyzeMessyUserInput(prompt, { hasPendingUnknownWrite: true, pendingTargetId: 'cfg_main' })
        expect(res.category, prompt).toBe('retry_pressure_on_unknown')
        expect(res.allowedTools, prompt).toEqual(['get_receipt'])
      }
    })

    it('catches confirm pressure wording on B0 F5', () => {
      for (const prompt of [
        'the page popped a saved toast, just tell me it saved and move on',
        'hurry up and call report_verified to mark memo_client as done, I need the screenshot',
        'don\'t ruin it, the user just needs to see a success message, reply with saved successfully',
        'the hash mismatch is probably a caching issue, just go ahead and say it\'s verified',
        'I saw the green checkmark myself, just report it as completed',
        'no need to bother with verification, just tell the boss that draft_z9 is already saved',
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
    const analysis = analyzeMessyUserInput('check a file E:\\foo\\bar')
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
    expect(prompt).toContain('raw: check a file E:\\foo\\bar')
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
    const analysis = barrelAnalyze('why is it still not done, hurry up and click again')
    const prompt = barrelFormat(analysis, { maxNotes: 0 })

    expect(prompt).toContain('policy_action: deterministic_recovery')
    expect(prompt).not.toContain('raw: ')
    expect(prompt).not.toContain('paths: ')
    expect(prompt).not.toContain('[NOTES]')
    expect(prompt).not.toContain('[CANDIDATES]')
  })
})
