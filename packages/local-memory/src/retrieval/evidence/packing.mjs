// The trusted host formats and counts the same request representation it will commit.
export function selectPacket(ranked, envelope, tokenizer, policy, stopped) {
  const { available, spend, window, used } = policy
  const { share = 0.25, minGain = 0.20, basePrice = 0.0008, windowPrice = 0.0015, costSensitivity = 0, modelPrice = 0, slotPenalty = 0.20, workingKeys = [] } = policy
  const finite = [available, spend, window, used, share, minGain, basePrice, windowPrice, costSensitivity, modelPrice, slotPenalty]
  if (finite.some(value => !Number.isFinite(value) || value < 0) || window <= 0 || share <= 0 || share > 1
    || used > window || !tokenizer?.id || !Array.isArray(workingKeys)) {
    throw new RangeError('packing_policy')
  }
  const budget = Math.min(Math.floor(available * share), Math.floor(spend), Math.floor(window - used), 4096)
  const chosen = []
  const seen = new Set(workingKeys)
  const slots = new Set()
  const trials = []
  let tokens = 0
  let packet = null
  while (!stopped()) {
    let best
    const utilization = (used + tokens) / window
    const price = basePrice + costSensitivity * modelPrice + windowPrice * utilization / (1 - Math.min(0.95, utilization))
    for (const item of ranked) {
      if (stopped())
        break
      if (seen.has(item.proof.evidenceKey))
        continue
      const proposed = envelope([...chosen, item].map(row => row.evidence))
      const cost = tokenizer.count(proposed)
      if (!Number.isSafeInteger(cost) || cost <= 0)
        throw new RangeError('prompt_token_count')
      const marginal = Math.max(0, cost - tokens)
      const utility = item.proof.utility - (slots.has(item.slot) ? slotPenalty : 0)
      const net = utility - price * marginal
      trials.push({ key: item.key, marginal, tokens: cost, utility, net, budgetFit: cost <= budget, meetsMinimum: net >= minGain })
      if (cost <= budget && net >= minGain && (!best || net > best.net))
        best = { item, proposed, cost, net }
    }
    if (!best || stopped())
      break
    chosen.push(best.item)
    seen.add(best.item.proof.evidenceKey)
    slots.add(best.item.slot)
    tokens = best.cost
    packet = best.proposed
  }
  return { chosen, packet, tokens, budget, tokenizerId: tokenizer.id, trials }
}
