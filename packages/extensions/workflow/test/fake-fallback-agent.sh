#!/bin/bash
# 兜底模型链测试用假 agent：
#   --model bad-model  ⇒ 直接失败（模拟限流 / 余额不足 / 起不来）
#   其他模型          ⇒ 成功，并且把关键信息打出来，好让测试能断言「确实换了模型」
set -u

MODEL="default"
PREV=""
for arg in "$@"; do
  if [ "$PREV" = "--model" ]; then MODEL="$arg"; fi
  PREV="$arg"
done

case "$MODEL" in bad*)
  echo "model $MODEL is unavailable (429)" >&2
  exit 1
  ;;
esac

SUBAGENT_EXT="no"
for arg in "$@"; do
  case "$arg" in
    *subagent.ts) SUBAGENT_EXT="yes" ;;
  esac
done

echo "OK model=$MODEL subagentExt=$SUBAGENT_EXT subagentModel=${WORKFLOW_SUBAGENT_MODEL:-none} agentCmd=${WORKFLOW_AGENT_COMMAND:-none}"
