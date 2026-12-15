#!/bin/bash
# 回环测试用假 agent：不调 LLM，按「节点 label + 本轮是第几次执行」输出固定文本。
#
#   agent2：前 2 轮说 NEED_MORE_INFO（逼出回边），第 3 轮说 DONE（走 true 分支出环）
#   agent1：每次都回 ANSWER
#
# WF_LOOP_MODE=never 时 agent2 永远不说 DONE —— 用来验证 globalMaxLoops 能掐死死循环。
set -u

LABEL="${WORKFLOW_NODE_LABEL:-}"
ITER="${WORKFLOW_ITERATION:-1}"
MODE="${WF_LOOP_MODE:-normal}"

case "$LABEL" in
  agent2)
    if [ "$MODE" = "never" ] || [ "$ITER" -lt 3 ]; then
      echo "NEED_MORE_INFO round=$ITER"
    else
      echo "DONE"
    fi
    ;;
  agent1)
    echo "ANSWER round=$ITER"
    ;;
  *)
    echo "PLAIN"
    ;;
esac
