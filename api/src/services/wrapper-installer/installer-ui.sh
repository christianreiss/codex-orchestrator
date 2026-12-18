# Installer output (docs/terminal-design.md §11, TD-16). One of three
# renderings, chosen once:
#   plain  stdout is not a terminal, or TERM=dumb: "cxx topic: message" lines
#          and READY/INCOMPLETE. Host spawn, agents and the docs read it; it
#          never changes (test/golden/wrapper-installer/plain-*.txt).
#   lines  a terminal without room for the card: one notice per event.
#   card   one live card in the doctor frame that settles in place.
# Every value from outside the script reaches the card as printable ASCII
# (ui_ascii), so ${#value} is its width in every POSIX shell; the card's own
# multi-byte glyphs sit at fixed places with a known width of one cell.

UI_TTY=0
UI_UTF8=0
if [ -t 1 ] && [ "${TERM:-dumb}" != "dumb" ]; then
  UI_TTY=1
fi
case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
  *UTF-8*|*utf-8*|*UTF8*|*utf8*)
    if [ "$UI_TTY" = "1" ]; then UI_UTF8=1; fi
    ;;
esac

UI_PARENT_PID=$$
UI_NL='
'
UI_TAB=$(printf '\t')
UI_ESC=$(printf '\033')
UI_STILL=0
if [ "${CXX_REDUCED_MOTION:-}" = "1" ]; then UI_STILL=1; fi

# The console's dark design tokens (docs/terminal-design.md §4) at the depth
# the terminal advertises: truecolor, then the xterm-256 index that the
# wrapper's colorprofile conversion picks for each token, then the 16 slots of
# terminalui.ansi16Palette.
UI_RESET=
UI_BOLD=
UI_CANVAS=
UI_INK=
UI_BORDER=
UI_DIM=
UI_OK=
UI_WARN=
UI_FAIL=
UI_INFO=
UI_CODEX=
UI_CLAUDE=
UI_GROK=
UI_KIMI=
UI_DEPTH=0
if [ "$UI_TTY" = "1" ] && [ -z "${NO_COLOR:-}" ]; then
  UI_RESET="${UI_ESC}[0m"
  UI_BOLD="${UI_ESC}[1m"
  case "${COLORTERM:-}" in
    truecolor|24bit) UI_DEPTH=24 ;;
    *)
      case "${TERM:-}" in
        *256color*) UI_DEPTH=256 ;;
        *) UI_DEPTH=16 ;;
      esac
      ;;
  esac
  if [ "$UI_DEPTH" = "24" ]; then
    UI_CANVAS="${UI_ESC}[48;2;11;14;20m"
    UI_INK="${UI_ESC}[38;2;229;233;240m"
    UI_BORDER="${UI_ESC}[38;2;72;83;103m"
    UI_DIM="${UI_ESC}[38;2;139;144;165m"
    UI_OK="${UI_ESC}[38;2;47;198;102m"
    UI_WARN="${UI_ESC}[38;2;250;189;66m"
    UI_FAIL="${UI_ESC}[38;2;237;120;120m"
    UI_INFO="${UI_ESC}[38;2;97;166;250m"
    UI_CODEX="${UI_ESC}[38;2;63;196;222m"
    UI_CLAUDE="${UI_ESC}[38;2;157;116;251m"
    UI_GROK="${UI_ESC}[38;2;155;153;49m"
    UI_KIMI="${UI_ESC}[38;2;205;121;194m"
  elif [ "$UI_DEPTH" = "256" ]; then
    UI_CANVAS="${UI_ESC}[48;5;233m"
    UI_INK="${UI_ESC}[38;5;189m"
    UI_BORDER="${UI_ESC}[38;5;240m"
    UI_DIM="${UI_ESC}[38;5;103m"
    UI_OK="${UI_ESC}[38;5;41m"
    UI_WARN="${UI_ESC}[38;5;215m"
    UI_FAIL="${UI_ESC}[38;5;210m"
    UI_INFO="${UI_ESC}[38;5;75m"
    UI_CODEX="${UI_ESC}[38;5;80m"
    UI_CLAUDE="${UI_ESC}[38;5;141m"
    UI_GROK="${UI_ESC}[38;5;137m"
    UI_KIMI="${UI_ESC}[38;5;175m"
  else
    UI_CANVAS="${UI_ESC}[40m"
    UI_INK="${UI_ESC}[97m"
    UI_BORDER="${UI_ESC}[90m"
    UI_DIM="${UI_ESC}[37m"
    UI_OK="${UI_ESC}[92m"
    UI_WARN="${UI_ESC}[93m"
    UI_FAIL="${UI_ESC}[91m"
    UI_INFO="${UI_ESC}[96m"
    UI_CODEX="${UI_ESC}[36m"
    UI_CLAUDE="${UI_ESC}[95m"
    UI_GROK="${UI_ESC}[97m"
    UI_KIMI="${UI_ESC}[97m"
  fi
fi
# A card line paints the canvas and the text ink behind itself (TD-5): UI_BASE
# opens it, UI_R ends a styled run without leaving the canvas.
UI_BASE="$UI_CANVAS$UI_INK"
UI_R="$UI_RESET$UI_BASE"

if [ "$UI_UTF8" = "1" ]; then
  UI_G_OK='✓'
  UI_G_WARN='!'
  UI_G_FAIL='×'
  UI_G_DOT='·'
  UI_G_UP='↑'
  UI_GW=1
  UI_BOX_TL='╭'
  UI_BOX_TR='╮'
  UI_BOX_BL='╰'
  UI_BOX_BR='╯'
  UI_BOX_H='─'
  UI_BOX_V='│'
  UI_SEP=' · '
  UI_FACT_SEP='  ·  '
  UI_FACT_SEP_W=5
  UI_BULLET='· '
  UI_ELLIPSIS='…'
  UI_ELLIPSIS_W=1
  UI_SPIN='⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏'
else
  UI_G_OK='OK'
  UI_G_WARN='!'
  UI_G_FAIL='X'
  UI_G_DOT='-'
  UI_G_UP='^'
  UI_GW=2
  UI_BOX_TL='+'
  UI_BOX_TR='+'
  UI_BOX_BL='+'
  UI_BOX_BR='+'
  UI_BOX_H='-'
  UI_BOX_V='|'
  UI_SEP=' - '
  UI_FACT_SEP=' | '
  UI_FACT_SEP_W=3
  UI_BULLET='- '
  UI_ELLIPSIS='...'
  UI_ELLIPSIS_W=3
  # The last frame is a backslash.
  # shellcheck disable=SC1003
  UI_SPIN='| / - \'
fi

# Card width follows the wrapper: min(columns - 2, 92). stdin is usually the
# curl pipe, so the terminal size is read from /dev/tty.
UI_COLS=
UI_ROWS=
if [ "$UI_TTY" = "1" ]; then
  UI_SIZE=$( { stty size </dev/tty; } 2>/dev/null) || UI_SIZE=
  case "$UI_SIZE" in
    *[0-9]' '[0-9]*)
      UI_ROWS=${UI_SIZE%% *}
      UI_COLS=${UI_SIZE##* }
      ;;
  esac
  case "$UI_COLS" in
    ''|*[!0-9]*) UI_COLS=$(tput cols 2>/dev/null) || UI_COLS= ;;
  esac
  case "$UI_ROWS" in
    ''|*[!0-9]*) UI_ROWS= ;;
  esac
fi
case "$UI_COLS" in
  ''|*[!0-9]*) UI_COLS=80 ;;
esac
UI_WIDTH=$((UI_COLS - 2))
if [ "$UI_WIDTH" -gt 92 ]; then UI_WIDTH=92; fi
if [ "$UI_WIDTH" -lt 36 ]; then UI_WIDTH=36; fi
UI_INNER=$((UI_WIDTH - 4))

# The card's rows: every step, then one per engine, all known before the
# first network call so the live card keeps one height (TD-16).
UI_ROW_IDS=
UI_ROW_COUNT=0
UI_LABEL_W=0
ui_row_add() {
  UI_ROW_IDS="$UI_ROW_IDS $1"
  UI_ROW_COUNT=$((UI_ROW_COUNT + 1))
  if [ "${#2}" -gt "$UI_LABEL_W" ]; then UI_LABEL_W=${#2}; fi
  eval "UI_ROW_${1}_LABEL=\$2 UI_ROW_${1}_STATE=wait UI_ROW_${1}_TONE= UI_ROW_${1}_VER= UI_ROW_${1}_STATUS= UI_ROW_${1}_PHASE= UI_ROW_${1}_T0="
}
ui_row_add config Config
if [ "$NEEDS_CLAUDE" = "1" ]; then ui_row_add node 'Node.js + npm'; fi
ui_row_add cxx cxx
ui_row_add native 'Native commands'
ui_row_add sched Schedule
ui_row_add maint Maintenance
if [ "$HAS_CODEX" = "1" ]; then ui_row_add codex Codex; fi
if [ "$HAS_CLAUDE" = "1" ]; then ui_row_add claude Claude; fi
if [ "$HAS_GROK" = "1" ]; then ui_row_add grok Grok; fi
if [ "$HAS_KIMI" = "1" ]; then ui_row_add kimi 'Kimi Code'; fi

# The card needs 60 columns and its live height plus the line under it; an
# unknown height keeps the lines.
UI_MODE=plain
if [ "$UI_TTY" = "1" ]; then
  UI_MODE=lines
  if [ "$UI_COLS" -ge 60 ] && [ -n "$UI_ROWS" ] && [ "$UI_ROWS" -gt $((UI_ROW_COUNT + 7)) ]; then
    UI_MODE=card
  fi
fi
# The wordmark is the one decoration of a card surface (operator decision
# 2026-12-18): truecolor and UTF-8 only, drawn once above the card.
UI_HERO=0
if [ "$UI_MODE" = "card" ] && [ "$UI_DEPTH" = "24" ] && [ "$UI_UTF8" = "1" ] && [ -n "${UI_WORDMARK_RGB:-}" ]; then
  UI_HERO=1
fi

UI_LIVE=0
UI_SETTLED=0
UI_PAINTER=
UI_PAINTED=0
UI_FRAME=0
UI_LAST_FRAME=
UI_T0=
UI_T_END=
UI_TICK=1
UI_GUIDE=
UI_GUIDE_N=0
UI_NEXT_NATIVE=0
UI_NEXT_PATH=0
UI_VERDICT=
UI_SENTENCE=
UI_ABORT_ROW=
UI_ABORT_STATUS=
UI_NOTICED=0
UI_STRAY_LOG=
UI_DIAG_LOG=
UI_BELOW_LOG=
UI_PAINT_RUN=
UI_VER_W=0
UI_HOST=
UI_BIN=
UI_ASCII=
UI_X=

ui_repeat() {
  UI_REPEAT_N=$2
  while [ "$UI_REPEAT_N" -gt 0 ]; do
    printf '%s' "$1"
    UI_REPEAT_N=$((UI_REPEAT_N - 1))
  done
}

# ui_ascii VALUE: VALUE as one line of printable ASCII in UI_ASCII. Escape
# sequences and multi-byte text from outside never reach the card.
ui_ascii() {
  UI_ASCII=$(printf '%s' "$1" | sed "s/$UI_ESC\[[0-9;?]*[A-Za-z]//g" | tr '\n\t' '  ' | LC_ALL=C tr -cd '\040-\176')
}

# ui_cut TEXT MAX [left]: TEXT (printable ASCII) clamped to MAX cells with an
# ellipsis in UI_X, its width in UI_X_W; "left" keeps the tail of a path.
ui_cut() {
  UI_X=$1
  if [ "${#UI_X}" -le "$2" ]; then
    UI_X_W=${#UI_X}
    return 0
  fi
  UI_CUT_KEEP=$(($2 - UI_ELLIPSIS_W))
  if [ "$UI_CUT_KEEP" -lt 0 ]; then UI_CUT_KEEP=0; fi
  while [ "${#UI_X}" -gt "$UI_CUT_KEEP" ]; do
    if [ "${3:-}" = "left" ]; then UI_X=${UI_X#?}; else UI_X=${UI_X%?}; fi
  done
  if [ "${3:-}" = "left" ]; then UI_X="$UI_ELLIPSIS$UI_X"; else UI_X="$UI_X$UI_ELLIPSIS"; fi
  UI_X_W=$((UI_CUT_KEEP + UI_ELLIPSIS_W))
}

ui_persona() {
  case "$1" in
    codex|cdx) UI_X=$UI_CODEX ;;
    claude|clx) UI_X=$UI_CLAUDE ;;
    grok|cgx) UI_X=$UI_GROK ;;
    kimi|ckx) UI_X=$UI_KIMI ;;
    *) UI_X= ;;
  esac
}

ui_prefix_of() {
  case "$1" in
    codex) UI_X=cdx ;;
    claude) UI_X=clx ;;
    grok) UI_X=cgx ;;
    kimi) UI_X=ckx ;;
    *) UI_X=$1 ;;
  esac
}

ui_badge() {
  case "$1" in
    cdx|clx|cgx|ckx)
      ui_persona "$1"
      printf '%s%s%s' "$UI_X$UI_BOLD" "$1" "$UI_RESET"
      ;;
    setup) printf '%s%s%s' "$UI_BOLD" "cxx" "$UI_RESET" ;;
    *) printf '%s%s%s' "$UI_BOLD" "$1" "$UI_RESET" ;;
  esac
}

# ui_notice TONE STYLE GLYPH ASCII_GLYPH ENGINE TOPIC DETAIL MESSAGE mirrors
# the wrapper notice (terminalui/notice.go). A terminal gets the glyph, engine
# badge, topic and message, with DETAIL hanging under the message column; the
# installer's topics share one column of 18 (7 before the card's room), so a
# run reads as a list. Non-UTF-8 terminals use the ASCII glyphs of TD-2. Pipes
# and TERM=dumb get the greppable "cdx topic: message" form, DETAIL indented
# two. While the card is live a notice waits below it instead of tearing it.
UI_TOPIC_COL=18
if [ "$UI_COLS" -lt 60 ]; then UI_TOPIC_COL=7; fi
ui_notice() {
  if [ "$UI_LIVE" = "1" ]; then
    ui_notice_line "$@" >>"$UI_BELOW_LOG"
    return 0
  fi
  ui_notice_line "$@"
}

ui_notice_line() {
  UI_PREFIX=$5
  if [ "$UI_PREFIX" = "setup" ]; then UI_PREFIX=cxx; fi
  UI_MSG=$8
  UI_DETAIL=$7
  if [ "$UI_UTF8" != "1" ]; then
    UI_MSG=$(printf '%s' "$UI_MSG" | sed 's/…/.../g')
    UI_DETAIL=$(printf '%s' "$UI_DETAIL" | sed 's/…/.../g')
  fi
  if [ "$UI_TTY" != "1" ]; then
    printf '%s %s: %s\n' "$UI_PREFIX" "$6" "$UI_MSG"
    if [ -n "$UI_DETAIL" ]; then printf '  %s\n' "$UI_DETAIL"; fi
    return 0
  fi
  UI_NOTICED=1
  # ASCII glyphs share two cells (OK beside - and !), so the topics align.
  UI_GLYPH=$(printf '%-2s' "$4")
  UI_GLYPH_W=2
  if [ "$UI_UTF8" = "1" ]; then
    UI_GLYPH=$3
    UI_GLYPH_W=1
  fi
  UI_MSG_STYLE=
  case "$1" in
    warn|fail) UI_MSG_STYLE=$UI_BOLD ;;
  esac
  printf "%s%s%s %s %s%-${UI_TOPIC_COL}s%s %s%s%s\n" \
    "$2" "$UI_GLYPH" "$UI_RESET" \
    "$(ui_badge "$5")" \
    "$UI_DIM" "$6" "$UI_RESET" \
    "$UI_MSG_STYLE" "$UI_MSG" "$UI_RESET"
  if [ -n "$UI_DETAIL" ]; then
    # Longer topics push the message right, exactly as PadRight does.
    UI_TOPIC_W=${#6}
    if [ "$UI_TOPIC_W" -lt "$UI_TOPIC_COL" ]; then UI_TOPIC_W=$UI_TOPIC_COL; fi
    ui_repeat ' ' $((${#UI_PREFIX} + UI_TOPIC_W + UI_GLYPH_W + 3))
    printf '%s%s%s\n' "$UI_DIM" "$UI_DETAIL" "$UI_RESET"
  fi
}

ui_progress() {
  ui_notice dim "$UI_DIM" '·' '-' "$1" "$2" "$3" "$4"
}

ui_ok() {
  ui_notice ok "$UI_OK$UI_BOLD" '✓' 'OK' "$1" "$2" "$3" "$4"
}

ui_fail() {
  ui_notice fail "$UI_FAIL$UI_BOLD" '×' 'X' "$1" "$2" "$3" "$4" >&2
}

ui_warn() {
  ui_notice warn "$UI_WARN$UI_BOLD" '!' '!' "$1" "$2" "$3" "$4"
}

ui_hint() {
  if [ "$UI_LIVE" = "1" ]; then
    printf '  %s%s%s\n' "$UI_DIM" "$1" "$UI_RESET" >>"$UI_BELOW_LOG"
    return 0
  fi
  UI_NOTICED=1
  printf '  %s%s%s\n' "$UI_DIM" "$1" "$UI_RESET"
}

# ui_carded: the card is on screen (live, or settled with its result).
ui_carded() {
  [ "$UI_LIVE" = "1" ] || [ "$UI_SETTLED" = "1" ]
}

# ui_fit TEXT MAX [left]: clamp ASCII text to MAX cells with an ellipsis;
# "left" keeps the tail, which is the useful end of a path.
ui_fit() {
  UI_FIT=$1
  if [ "${#UI_FIT}" -gt "$2" ]; then
    if [ "${3:-}" = "left" ]; then
      UI_FIT="…$(printf '%s' "$1" | cut -c "$((${#1} - $2 + 2))-")"
    else
      UI_FIT="$(printf '%s' "$1" | cut -c "1-$(($2 - 1))")…"
    fi
    UI_FIT_LEN=$2
  else
    UI_FIT_LEN=${#UI_FIT}
  fi
}

# ui_card_row STYLED VISIBLE_WIDTH: a row of the lines-mode header card.
ui_card_row() {
  printf '%s│%s %s' "$UI_CODEX$UI_BOLD" "$UI_RESET" "$1"
  ui_repeat ' ' $((UI_WIDTH - 4 - $2))
  printf ' %s│%s\n' "$UI_DIM" "$UI_RESET"
}

ui_card_edge() {
  printf '%s%s───%s%s' "$UI_CODEX$UI_BOLD" "$1" "$UI_RESET" "$UI_DIM"
  ui_repeat '─' $((UI_WIDTH - 5))
  printf '%s%s\n' "$2" "$UI_RESET"
}

# ui_header opens the output: the wordmark on a truecolor card terminal (the
# card itself appears with the first step), the header card on a UTF-8
# terminal, the plain banner everywhere else.
ui_header() {
  if [ "$UI_MODE" = "card" ]; then
    printf '\n'
    if [ "$UI_HERO" = "1" ]; then ui_hero; fi
    UI_NOTICED=0
    return 0
  fi
  if [ "$UI_UTF8" = "1" ]; then
    UI_INNER_H=$((UI_WIDTH - 4))
    UI_ENGINES=
    for UI_E in codex claude grok kimi; do
      case " $UI_ROW_IDS " in
        *" $UI_E "*) ;;
        *) continue ;;
      esac
      eval "UI_E_LABEL=\$UI_ROW_${UI_E}_LABEL"
      ui_persona "$UI_E"
      if [ -n "$UI_ENGINES" ]; then UI_ENGINES="$UI_ENGINES $UI_DIM+$UI_RESET "; fi
      UI_ENGINES="$UI_ENGINES$UI_X$UI_BOLD$UI_E_LABEL$UI_RESET"
    done
    printf '\n'
    ui_card_edge '╭' '╮'
    ui_card_row "$UI_CODEX${UI_BOLD}CXX$UI_RESET$UI_DIM  /  $UI_RESET${UI_BOLD}SETUP$UI_RESET" 13
    ui_card_row '' 0
    ui_fit "$HOST_LABEL" $((UI_INNER_H - 9))
    ui_card_row "${UI_DIM}host     $UI_RESET$UI_BOLD$UI_FIT$UI_RESET" $((UI_FIT_LEN + 9))
    ui_card_row "${UI_DIM}engines  $UI_RESET$UI_ENGINES" $((${#INSTALL_LABEL} + 9))
    ui_fit "$BIN_DIR" $((UI_INNER_H - 9)) left
    ui_card_row "${UI_DIM}bin      $UI_RESET$UI_FIT" $((UI_FIT_LEN + 9))
    ui_card_edge '╰' '╯'
    printf '\n'
  elif [ "$UI_TTY" = "1" ]; then
    printf '\n%s==%s %sCXX  /  SETUP%s %s==%s\n' "$UI_DIM" "$UI_RESET" "$UI_BOLD" "$UI_RESET" "$UI_DIM" "$UI_RESET"
    printf '   %s | %s | %s\n\n' "$HOST_LABEL" "$INSTALL_LABEL" "$BIN_DIR"
  else
    printf '\n== CODEX ORCHESTRATOR / HOST SETUP ==\n'
    printf '   %s | %s | %s\n\n' "$HOST_LABEL" "$INSTALL_LABEL" "$BIN_DIR"
  fi
}

# ui_hero: "cxx  /  S E T U P" centred over the card on the canvas, its
# letters shaded across the installed engines' colours as the launchpad title
# is (UI_WORDMARK_RGB, computed by the server, one r;g;b per letter).
ui_hero() {
  UI_HERO_LEFT=$(((UI_WIDTH - 17) / 2))
  UI_HERO_RIGHT=$((UI_WIDTH - 17 - UI_HERO_LEFT))
  printf '%s' "$UI_BASE"
  ui_repeat ' ' "$UI_WIDTH"
  printf '%s\n%s' "$UI_RESET" "$UI_BASE"
  ui_repeat ' ' "$UI_HERO_LEFT"
  printf '%scxx%s%s  /  %s' "$UI_BOLD" "$UI_R" "$UI_DIM" "$UI_R"
  UI_HERO_I=0
  for UI_HERO_RGB in $UI_WORDMARK_RGB; do
    UI_HERO_I=$((UI_HERO_I + 1))
    case "$UI_HERO_I" in
      1) UI_HERO_L=S ;;
      2) UI_HERO_L=E ;;
      3) UI_HERO_L=T ;;
      4) UI_HERO_L=U ;;
      *) UI_HERO_L=P ;;
    esac
    if [ "$UI_HERO_I" -gt 1 ]; then printf ' '; fi
    printf '%s[38;2;%sm%s%s' "$UI_ESC" "$UI_HERO_RGB" "$UI_HERO_L" "$UI_R"
  done
  ui_repeat ' ' "$UI_HERO_RIGHT"
  printf '%s\n%s' "$UI_RESET" "$UI_BASE"
  ui_repeat ' ' "$UI_WIDTH"
  printf '%s\n' "$UI_RESET"
}

ui_divider() {
  if [ "$UI_MODE" = "card" ] && ui_carded; then return 0; fi
  if [ "$UI_UTF8" = "1" ]; then
    printf '\n%s' "$UI_DIM"
    ui_repeat '─' "$UI_WIDTH"
    printf '%s\n' "$UI_RESET"
  else
    printf '%s\n' '----------------------------------------------'
  fi
}

# ui_result_ok WORD TEXT: the success line. The card says it in its verdict,
# settled by ui_settle once the Next steps are known.
ui_result_ok() {
  if [ "$UI_LIVE" = "1" ]; then
    if [ "${BIN_ROOT_ON_PATH:-1}" = "0" ]; then UI_NEXT_PATH=1; fi
    ui_settle ready
    return 0
  fi
  if [ "$UI_SETTLED" = "1" ]; then return 0; fi
  if [ "$UI_TTY" = "1" ]; then
    printf '%s%s Ready%s  %s\n\n' "$UI_OK$UI_BOLD" "$UI_G_OK" "$UI_RESET" "$2"
  else
    printf '%s | %s\n' "$1" "$2"
  fi
}

# ui_result_fail WORD TEXT: the failure line, or the settled Incomplete card.
ui_result_fail() {
  if [ "$UI_LIVE" = "1" ]; then
    if [ "${BIN_ROOT_ON_PATH:-1}" = "0" ]; then
      # $PATH must remain literal for the parent shell.
      # shellcheck disable=SC2016
      ui_guide "Before running:" "export PATH=\"$BIN_ROOT:\$PATH\""
    fi
    ui_settle incomplete
    return 0
  fi
  if [ "$UI_SETTLED" = "1" ]; then return 0; fi
  if [ "$UI_TTY" = "1" ]; then
    printf '%s%s Incomplete%s  %s\n\n' "$UI_FAIL$UI_BOLD" "$UI_G_FAIL" "$UI_RESET" "$2" >&2
  else
    printf '%s | %s\n' "$1" "$2" >&2
  fi
}

# ui_retry_hint TEXT: a retry hint under the failure lines; the card already
# lists it under Guidance.
ui_retry_hint() {
  if ui_carded; then return 0; fi
  ui_hint "$1"
}

# ui_hint_cmd ENGINE COMMAND DESCRIPTION: a next-step command in the engine
# accent. The plain form keeps the historical fixed-column text; the card
# lists its own Next steps.
ui_hint_cmd() {
  if ui_carded; then return 0; fi
  if [ "$UI_UTF8" = "1" ]; then
    printf '  %s%-11s%s%s%s\n' "$(ui_badge "$1")" " $2" "$UI_DIM" "$3" "$UI_RESET"
  else
    printf '  %-14s%s\n' "$1 $2" "$3"
  fi
}

ui_path_hint() {
  # $PATH must remain literal for the parent shell.
  # shellcheck disable=SC2016
  printf '  %sBefore running:%s export PATH="%s:$PATH"\n' "$UI_DIM" "$UI_RESET" "$BIN_ROOT"
}

# ui_path_warning: BIN_ROOT is not on the parent shell's PATH. The card puts
# the export under Next (on success) or Guidance (on failure) instead.
ui_path_warning() {
  if [ "$UI_LIVE" = "1" ]; then
    UI_NEXT_PATH=1
    return 0
  fi
  if [ "$UI_SETTLED" = "1" ]; then return 0; fi
  ui_warn "setup" "PATH" "$BIN_ROOT" "not active in the parent shell"
  ui_path_hint
}

# ui_path_conflict NAME FOUND: NAME resolves to another binary in this shell.
ui_path_conflict() {
  if ui_carded; then
    ui_guide "$1 in this shell is $2, not the new one. Refresh it with hash -r, or start it directly:" "$BIN_ROOT/$1 run"
    return 0
  fi
  ui_warn "$1" "PATH" "$2" "expected $BIN_ROOT/$1"
  ui_hint "Refresh the parent shell: hash -r; or run directly: $BIN_ROOT/$1 run"
}

# ui_print_log FILE: a subprocess's diagnostics, complete and muted.
ui_print_log() {
  printf '%s' "$UI_DIM"
  "$PYTHON" - "$1" <<'PY_STEP_LOG'
import sys
with open(sys.argv[1], encoding="utf-8", errors="replace") as fh:
    lines = fh.read().splitlines()
# Preserve complete actionable records; never truncate a path, hostname or
# repair command to the terminal width. Bound unusually verbose subprocesses.
if len(lines) > 80:
    lines = lines[:40] + [f"... {len(lines) - 80} additional diagnostic lines omitted ..."] + lines[-40:]
for line in lines:
    print("      " + line)
PY_STEP_LOG
  printf '%s' "$UI_RESET"
}

# show_step_log [STEP]: the step log, under the failure line; with the card it
# waits below the settled card, named by its step.
show_step_log() {
  if [ -n "$STEP_LOG" ] && [ -s "$STEP_LOG" ]; then
    if [ "$UI_LIVE" = "1" ]; then
      printf '  %s%s%s\n' "$UI_BOLD" "${1:-Details}" "$UI_RESET" >>"$UI_DIAG_LOG"
      ui_print_log "$STEP_LOG" >>"$UI_DIAG_LOG"
      return 0
    fi
    ui_print_log "$STEP_LOG" >&2
  fi
}

# ---- the live card --------------------------------------------------------

# ui_step ROW PHASE [PREFIX TOPIC MESSAGE]: ROW starts. Without the card it
# prints the progress notice, when one is given.
ui_step() {
  if [ "$UI_MODE" != "card" ] || [ "$UI_SETTLED" = "1" ]; then
    if [ -n "${3:-}" ]; then ui_progress "$3" "$4" "" "$5"; fi
    return 0
  fi
  ui_card_begin
  ui_painter_stop
  UI_STEP_T0=$(date +%s 2>/dev/null) || UI_STEP_T0=
  case "$UI_STEP_T0" in
    ''|*[!0-9]*) UI_STEP_T0= ;;
  esac
  eval "UI_ROW_${1}_STATE=run UI_ROW_${1}_PHASE=\$2 UI_ROW_${1}_T0=\$UI_STEP_T0"
  ui_card_paint live
  ui_painter_start
}

# ui_phase ROW PHASE: the running ROW moved on to PHASE.
ui_phase() {
  if [ "$UI_LIVE" != "1" ]; then return 0; fi
  ui_painter_stop
  eval "UI_ROW_${1}_PHASE=\$2"
  ui_card_paint live
  ui_painter_start
}

# ui_live: the card is on screen and still running.
ui_live() {
  [ "$UI_LIVE" = "1" ]
}

# ui_done ROW TONE VERSION STATUS FN PREFIX TOPIC DETAIL MESSAGE: ROW has its
# result. TONE is ok, up (changed this run), warn, fail or info (muted, never
# a warning). VERSION "=" keeps the row's version. STATUS holds parts split by
# "|"; a part that starts with "!" carries the trouble. Without the card FN
# (ui_ok, ui_warn, ui_fail or true) prints the notice as it always did.
ui_done() {
  if [ "$UI_MODE" != "card" ] || [ "$UI_SETTLED" = "1" ]; then
    "$5" "${6:-}" "${7:-}" "${8:-}" "${9:-}"
    return 0
  fi
  ui_card_begin
  ui_painter_stop
  if [ "$3" = "=" ]; then
    eval "UI_DONE_VER=\$UI_ROW_${1}_VER"
  else
    ui_ascii "$3"
    UI_DONE_VER=$UI_ASCII
  fi
  ui_ascii "$4"
  eval "UI_ROW_${1}_STATE=done UI_ROW_${1}_TONE=\$2 UI_ROW_${1}_VER=\$UI_DONE_VER UI_ROW_${1}_STATUS=\$UI_ASCII"
  if [ "${#UI_DONE_VER}" -gt "$UI_VER_W" ]; then UI_VER_W=${#UI_DONE_VER}; fi
  if [ "$UI_VER_W" -gt 24 ]; then UI_VER_W=24; fi
  ui_card_paint live
}

# ui_guide TEXT [COMMAND]: a step the operator has to take, numbered under
# Guidance. COMMAND stays in one piece on a line of its own when the two do
# not fit on one line, so it can be copied.
ui_guide() {
  ui_ascii "$1"
  UI_GUIDE_TEXT=$UI_ASCII
  ui_ascii "${2:-}"
  UI_GUIDE="$UI_GUIDE$UI_GUIDE_TEXT$UI_TAB$UI_ASCII$UI_NL"
  UI_GUIDE_N=$((UI_GUIDE_N + 1))
}

ui_card_begin() {
  if [ "$UI_LIVE" = "1" ] || [ "$UI_SETTLED" = "1" ]; then return 0; fi
  UI_STRAY_LOG=$(mktemp "${TMPDIR:-/tmp}/cxx.ui.XXXXXX")
  UI_DIAG_LOG=$(mktemp "${TMPDIR:-/tmp}/cxx.ui.XXXXXX")
  UI_BELOW_LOG=$(mktemp "${TMPDIR:-/tmp}/cxx.ui.XXXXXX")
  UI_PAINT_RUN=$(mktemp "${TMPDIR:-/tmp}/cxx.ui.XXXXXX")
  ui_ascii "$HOST_LABEL"
  UI_HOST=$UI_ASCII
  ui_ascii "$BIN_DIR"
  UI_BIN=$UI_ASCII
  UI_T0=$(date +%s 2>/dev/null) || UI_T0=
  case "$UI_T0" in
    ''|*[!0-9]*) UI_T0= ;;
  esac
  if [ "$UI_STILL" = "0" ] && sleep 0.1 2>/dev/null; then UI_TICK=0.1; fi
  # Nothing but the card may write into its region: stray diagnostics wait in
  # a log until it settles. fd 9 is the install lock, fd 8 keeps stderr.
  exec 8>&2 2>>"$UI_STRAY_LOG"
  # A notice between the header and the card keeps a line of air.
  if [ "$UI_NOTICED" = "1" ]; then printf '\n'; fi
  printf '%s[?25l' "$UI_ESC"
  UI_LIVE=1
}

# The painter is a subshell that repaints the card it was started with, so
# the spinner turns and the time runs while a step works in the foreground.
# It paints only while its run file exists and stops between two frames once
# the file is gone, and by itself once the installer is gone; only ui_step
# starts it and every other card call stops it first, so it and the installer
# never write at the same time. A file, not a signal, stops it: dash loses a
# TERM that arrives before the subshell has set its own trap, and the
# installer would then wait for a painter that never stops.
ui_painter_start() {
  if [ "$UI_STILL" = "1" ] || [ "$UI_LIVE" != "1" ]; then return 0; fi
  : >"$UI_PAINT_RUN"
  (
    trap - EXIT
    exec 9>&- 8>&-
    UI_PAINT_STOP=0
    trap 'UI_PAINT_STOP=1' TERM
    while [ "$UI_PAINT_STOP" = "0" ] && [ -e "$UI_PAINT_RUN" ]; do
      sleep "$UI_TICK" || break
      if [ "$UI_PAINT_STOP" != "0" ] || [ ! -e "$UI_PAINT_RUN" ] || ! kill -0 "$UI_PARENT_PID" 2>/dev/null; then break; fi
      # The frame counter turns only in the painter's copy; that is the point.
      # shellcheck disable=SC2030
      UI_FRAME=$((UI_FRAME + 1))
      ui_card_paint live
    done
  ) &
  UI_PAINTER=$!
}

ui_painter_stop() {
  if [ -n "$UI_PAINTER" ]; then
    rm -f "$UI_PAINT_RUN"
    wait "$UI_PAINTER" 2>/dev/null || true
    UI_PAINTER=
  fi
}

# ui_card_paint live|final: one write per frame. The block keeps its height
# while it runs; the settled card may be taller and clears what is below it.
ui_card_paint() {
  UI_FRAME_TEXT=$(ui_card_compose "$1")
  UI_FRAME_N=${UI_FRAME_TEXT##*"$UI_NL"}
  UI_FRAME_TEXT=${UI_FRAME_TEXT%"$UI_NL"*}
  if [ "$UI_STILL" = "1" ] && [ "$1" = "live" ] && [ "$UI_FRAME_TEXT" = "$UI_LAST_FRAME" ]; then return 0; fi
  UI_LAST_FRAME=$UI_FRAME_TEXT
  UI_OUT=
  if [ "$UI_PAINTED" -gt 0 ]; then UI_OUT="${UI_ESC}[${UI_PAINTED}A"; fi
  UI_OUT="$UI_OUT$UI_FRAME_TEXT$UI_NL"
  if [ "$1" = "final" ] || [ "$UI_FRAME_N" -lt "$UI_PAINTED" ]; then UI_OUT="$UI_OUT${UI_ESC}[J"; fi
  UI_PAINTED=$UI_FRAME_N
  printf '%s' "$UI_OUT"
}

ui_elapsed() {
  if [ "$1" -lt 60 ]; then
    UI_X="$1 s"
  else
    UI_ELAPSED_S=$(($1 % 60))
    if [ "$UI_ELAPSED_S" -lt 10 ]; then UI_ELAPSED_S="0$UI_ELAPSED_S"; fi
    UI_X="$(($1 / 60))m ${UI_ELAPSED_S}s"
  fi
}

# ---- composing a frame (runs in a command substitution) ------------------

# ui_cl CONTENT WIDTH: one framed line, CONTENT padded to the inner width.
ui_cl() {
  UI_PADN=$((UI_INNER - $2))
  if [ "$UI_PADN" -lt 0 ]; then UI_PADN=0; fi
  printf '\r%s[K%s%s%s%s %s' "$UI_ESC" "$UI_BASE" "$UI_CODEX$UI_BOLD" "$UI_BOX_V" "$UI_R" "$1"
  printf "%${UI_PADN}s" ''
  printf ' %s%s%s\n' "$UI_DIM" "$UI_BOX_V" "$UI_RESET"
  UI_N=$((UI_N + 1))
}

ui_cedge() {
  printf '\r%s[K%s%s%s' "$UI_ESC" "$UI_BASE" "$UI_CODEX$UI_BOLD" "$1"
  ui_repeat "$UI_BOX_H" 3
  printf '%s%s' "$UI_R" "$UI_DIM"
  ui_repeat "$UI_BOX_H" $((UI_WIDTH - 5))
  printf '%s%s\n' "$2" "$UI_RESET"
  UI_N=$((UI_N + 1))
}

# ui_cdivider LABEL: a blank line, then the section name and a quiet rule.
ui_cdivider() {
  ui_cl '' 0
  UI_RULE=
  UI_RULE_N=$((UI_INNER - ${#1} - 1))
  while [ "$UI_RULE_N" -gt 0 ]; do
    UI_RULE="$UI_RULE$UI_BOX_H"
    UI_RULE_N=$((UI_RULE_N - 1))
  done
  ui_cl "$UI_INK$1$UI_R $UI_BORDER$UI_RULE$UI_R" "$UI_INNER"
}

# ui_cwrap TEXT WIDTH INDENT [STYLE]: TEXT word-wrapped to WIDTH, every line
# after the first indented by INDENT. UI_LEAD/UI_LEAD_W start the first line.
ui_cwrap() {
  UI_WRAP_LINE=
  UI_WRAP_FIRST=1
  set -f
  for UI_WORD in $1; do
    # A word longer than the line (a path) is split, never shortened.
    while [ "${#UI_WORD}" -gt "$2" ]; do
      if [ -n "$UI_WRAP_LINE" ]; then ui_cwrap_flush "$3" "${4:-}"; fi
      UI_WRAP_LINE=$(printf "%.${2}s" "$UI_WORD")
      UI_WORD=${UI_WORD#"$UI_WRAP_LINE"}
      ui_cwrap_flush "$3" "${4:-}"
    done
    if [ -z "$UI_WORD" ]; then continue; fi
    if [ -z "$UI_WRAP_LINE" ]; then
      UI_WRAP_LINE=$UI_WORD
    elif [ $((${#UI_WRAP_LINE} + 1 + ${#UI_WORD})) -le "$2" ]; then
      UI_WRAP_LINE="$UI_WRAP_LINE $UI_WORD"
    else
      ui_cwrap_flush "$3" "${4:-}"
      UI_WRAP_LINE=$UI_WORD
    fi
  done
  set +f
  if [ -n "$UI_WRAP_LINE" ]; then ui_cwrap_flush "$3" "${4:-}"; fi
}

# ui_citem TEXT COMMAND WIDTH INDENT: a Guidance or Next item. The command
# follows the text on its line when both fit, else it takes a line of its own.
ui_citem() {
  if [ -z "$2" ]; then
    ui_cwrap "$1" "$3" "$4"
  elif [ $((${#1} + 1 + ${#2})) -le "$3" ]; then
    UI_WRAP_FIRST=1
    UI_WRAP_LINE="$1 $UI_INK$2"
    UI_CITEM_W=$((${#1} + 1 + ${#2}))
    ui_cl "$UI_LEAD$UI_WRAP_LINE$UI_R" $((UI_LEAD_W + UI_CITEM_W))
  else
    ui_cwrap "$1" "$3" "$4"
    UI_CC=$2
    UI_WRAP_LINE=
    while [ -n "$UI_CC" ]; do
      UI_WRAP_LINE=$(printf "%.${3}s" "$UI_CC")
      UI_CC=${UI_CC#"$UI_WRAP_LINE"}
      ui_cwrap_flush "$4" "$UI_INK"
    done
  fi
}

ui_cwrap_flush() {
  if [ "$UI_WRAP_FIRST" = "1" ]; then
    ui_cl "$UI_LEAD$2$UI_WRAP_LINE$UI_R" $((UI_LEAD_W + ${#UI_WRAP_LINE}))
    UI_WRAP_FIRST=0
  else
    UI_WRAP_PAD=$(printf "%${1}s" '')
    ui_cl "$UI_WRAP_PAD$2$UI_WRAP_LINE$UI_R" $(($1 + ${#UI_WRAP_LINE}))
  fi
  UI_WRAP_LINE=
}

ui_spin() {
  set -f
  # shellcheck disable=SC2086
  set -- $UI_SPIN
  set +f
  # shellcheck disable=SC2031
  UI_SPIN_I=$((UI_FRAME % $# + 1))
  eval "UI_X=\${$UI_SPIN_I}"
}

# ui_row_glyph STATE TONE: the mark in front of a row (styled in UI_X): the
# spinner while it works, then its result; information is a muted dot.
ui_row_glyph() {
  case "$1:$2" in
    wait:*) UI_G=$UI_G_DOT UI_GC=$UI_DIM ;;
    run:*)
      UI_G=$UI_G_DOT
      UI_GC=$UI_DIM
      if [ "$UI_STILL" = "0" ]; then
        ui_spin
        UI_G=$UI_X
        UI_GC=$UI_INFO
      fi
      ;;
    *:fail) UI_G=$UI_G_FAIL UI_GC="$UI_FAIL$UI_BOLD" ;;
    *:warn) UI_G=$UI_G_WARN UI_GC="$UI_WARN$UI_BOLD" ;;
    *:up) UI_G=$UI_G_UP UI_GC="$UI_INFO$UI_BOLD" ;;
    *:info) UI_G=$UI_G_DOT UI_GC=$UI_DIM ;;
    *) UI_G=$UI_G_OK UI_GC="$UI_OK$UI_BOLD" ;;
  esac
  UI_G_W=1
  if [ "$UI_UTF8" != "1" ]; then UI_G_W=${#UI_G}; fi
  UI_X="$UI_GC$UI_G$UI_R"
  while [ "$UI_G_W" -lt "$UI_GW" ]; do
    UI_X="$UI_X "
    UI_G_W=$((UI_G_W + 1))
  done
}

# ui_part_style INDEX TEXT TROUBLE: the colour of one status part. The part
# that carries the trouble takes its consequence colour; the first part is the
# text ink, the rest context in the muted ink; information is muted
# throughout (TD-15's rule for the update card).
ui_part_style() {
  if [ "$UI_ROW_TONE" = "info" ]; then
    UI_X=$UI_DIM
  elif [ "$3" = "1" ]; then
    if [ "$UI_ROW_TONE" = "fail" ]; then UI_X=$UI_FAIL; else UI_X=$UI_WARN; fi
  elif [ "$1" = "0" ]; then
    UI_X=$UI_INK
  else
    UI_X=$UI_DIM
  fi
}

# ui_row_status LEAD LEAD_WIDTH STATUS WIDTH live|final: a settled row's
# parts. Live it is one line, cut to fit, so the card keeps its height.
# Settled nothing is cut: a part that does not fit starts a line of its own
# behind the separator's dot, and a long part wraps by words.
ui_row_status() {
  UI_RS_LEAD=$1
  UI_RS_LEAD_W=$2
  UI_RS_W=$4
  UI_RS_MODE=$5
  UI_RS_EXPLICIT=0
  case "|$3" in
    *'|!'*) UI_RS_EXPLICIT=1 ;;
  esac
  UI_RS_OLD_IFS=$IFS
  IFS='|'
  set -f
  # shellcheck disable=SC2086
  set -- $3
  set +f
  IFS=$UI_RS_OLD_IFS
  UI_RS_LINE=
  UI_RS_LINE_W=0
  UI_RS_I=0
  UI_RS_FIRST=1
  for UI_RS_PART in "$@"; do
    UI_RS_TROUBLE=0
    case "$UI_RS_PART" in
      '!'*)
        UI_RS_TROUBLE=1
        UI_RS_PART=${UI_RS_PART#!}
        ;;
    esac
    if [ "$UI_RS_I" = "0" ] && [ "$UI_RS_EXPLICIT" = "0" ]; then
      case "$UI_ROW_TONE" in
        fail|warn) UI_RS_TROUBLE=1 ;;
      esac
    fi
    if [ -z "$UI_RS_PART" ]; then
      UI_RS_I=$((UI_RS_I + 1))
      continue
    fi
    ui_part_style "$UI_RS_I" "$UI_RS_PART" "$UI_RS_TROUBLE"
    UI_RS_STYLE=$UI_X
    UI_RS_I=$((UI_RS_I + 1))
    if [ "$UI_RS_LINE_W" -gt 0 ]; then
      if [ $((UI_RS_LINE_W + 3 + ${#UI_RS_PART})) -le "$UI_RS_W" ]; then
        UI_RS_LINE="$UI_RS_LINE$UI_DIM$UI_SEP$UI_R$UI_RS_STYLE$UI_RS_PART$UI_R"
        UI_RS_LINE_W=$((UI_RS_LINE_W + 3 + ${#UI_RS_PART}))
        continue
      fi
      if [ "$UI_RS_MODE" = "live" ]; then
        UI_RS_ROOM=$((UI_RS_W - UI_RS_LINE_W - 3))
        if [ "$UI_RS_ROOM" -gt "$UI_ELLIPSIS_W" ]; then
          ui_cut "$UI_RS_PART" "$UI_RS_ROOM"
          UI_RS_LINE="$UI_RS_LINE$UI_DIM$UI_SEP$UI_R$UI_RS_STYLE$UI_X$UI_R"
          UI_RS_LINE_W=$((UI_RS_LINE_W + 3 + UI_X_W))
        fi
        break
      fi
      ui_row_status_flush
      UI_RS_LINE="$UI_DIM$UI_BULLET$UI_R"
      UI_RS_LINE_W=2
    fi
    if [ "$UI_RS_MODE" = "live" ]; then
      ui_cut "$UI_RS_PART" $((UI_RS_W - UI_RS_LINE_W))
      UI_RS_LINE="$UI_RS_LINE$UI_RS_STYLE$UI_X$UI_R"
      UI_RS_LINE_W=$((UI_RS_LINE_W + UI_X_W))
      continue
    fi
    ui_row_status_words "$UI_RS_PART"
  done
  ui_row_status_flush
}

# ui_row_status_words TEXT: TEXT appended to the open line, wrapped by words;
# a continuation lines up two cells in, under the part's first word.
ui_row_status_words() {
  UI_RS_OPEN=$UI_RS_LINE_W
  UI_RS_CONT=$(printf "%${UI_RS_LINE_W}s" '')
  UI_RS_WORDS=
  set -f
  for UI_RS_WORD in $1; do
    while [ "${#UI_RS_WORD}" -gt $((UI_RS_W - 2)) ]; do
      UI_RS_CHUNK=$(printf "%.$((UI_RS_W - 2))s" "$UI_RS_WORD")
      UI_RS_WORD=${UI_RS_WORD#"$UI_RS_CHUNK"}
      if [ -n "$UI_RS_WORDS" ] || [ "$UI_RS_LINE_W" -gt 0 ]; then
        UI_RS_LINE="$UI_RS_LINE$UI_RS_STYLE$UI_RS_WORDS$UI_R"
        UI_RS_LINE_W=$((UI_RS_OPEN + ${#UI_RS_WORDS}))
        ui_row_status_flush
        UI_RS_LINE=$UI_RS_CONT
        UI_RS_LINE_W=${#UI_RS_CONT}
      fi
      UI_RS_WORDS=$UI_RS_CHUNK
      UI_RS_OPEN=$UI_RS_LINE_W
    done
    if [ -z "$UI_RS_WORD" ]; then continue; fi
    if [ -z "$UI_RS_WORDS" ]; then
      UI_RS_TRY=$UI_RS_WORD
    else
      UI_RS_TRY="$UI_RS_WORDS $UI_RS_WORD"
    fi
    if [ $((UI_RS_OPEN + ${#UI_RS_TRY})) -le "$UI_RS_W" ] || [ -z "$UI_RS_WORDS" ]; then
      UI_RS_WORDS=$UI_RS_TRY
      continue
    fi
    UI_RS_LINE="$UI_RS_LINE$UI_RS_STYLE$UI_RS_WORDS$UI_R"
    UI_RS_LINE_W=$((UI_RS_OPEN + ${#UI_RS_WORDS}))
    ui_row_status_flush
    UI_RS_LINE=$UI_RS_CONT
    UI_RS_LINE_W=${#UI_RS_CONT}
    UI_RS_OPEN=${#UI_RS_CONT}
    UI_RS_WORDS=$UI_RS_WORD
  done
  set +f
  UI_RS_LINE="$UI_RS_LINE$UI_RS_STYLE$UI_RS_WORDS$UI_R"
  UI_RS_LINE_W=$((UI_RS_OPEN + ${#UI_RS_WORDS}))
}

ui_row_status_flush() {
  if [ "$UI_RS_FIRST" = "1" ]; then
    ui_cl "$UI_RS_LEAD$UI_RS_LINE" $((UI_RS_LEAD_W + UI_RS_LINE_W))
    UI_RS_FIRST=0
  elif [ "$UI_RS_LINE_W" -gt 0 ]; then
    UI_RS_PAD=$(printf "%${UI_RS_LEAD_W}s" '')
    ui_cl "$UI_RS_PAD$UI_RS_LINE" $((UI_RS_LEAD_W + UI_RS_LINE_W))
  fi
  UI_RS_LINE=
  UI_RS_LINE_W=0
}

ui_card_rows() {
  UI_VW=$UI_VER_W
  # The status keeps at least 22 cells; on a narrow card the versions give way.
  UI_VW_MAX=$((UI_INNER - UI_GW - 1 - UI_LABEL_W - 2 - 2 - 22))
  if [ "$UI_VW_MAX" -lt 7 ]; then UI_VW_MAX=7; fi
  if [ "$UI_VW" -gt "$UI_VW_MAX" ]; then UI_VW=$UI_VW_MAX; fi
  UI_INDENT=$((UI_GW + 1 + UI_LABEL_W + 2))
  if [ "$UI_VW" -gt 0 ]; then UI_INDENT=$((UI_INDENT + UI_VW + 2)); fi
  UI_STATUS_W=$((UI_INNER - UI_INDENT))
  if [ "$UI_STATUS_W" -lt 8 ]; then UI_STATUS_W=8; fi
  for UI_ID in $UI_ROW_IDS; do
    eval "UI_ROW_LABEL=\$UI_ROW_${UI_ID}_LABEL UI_ROW_STATE=\$UI_ROW_${UI_ID}_STATE UI_ROW_TONE=\$UI_ROW_${UI_ID}_TONE UI_ROW_VER=\$UI_ROW_${UI_ID}_VER UI_ROW_STATUS=\$UI_ROW_${UI_ID}_STATUS UI_ROW_PHASE=\$UI_ROW_${UI_ID}_PHASE UI_ROW_T0=\$UI_ROW_${UI_ID}_T0"
    ui_row_glyph "$UI_ROW_STATE" "$UI_ROW_TONE"
    UI_LEAD="$UI_X "
    case "$UI_ID" in
      codex|claude|grok|kimi)
        ui_persona "$UI_ID"
        UI_LABEL_STYLE="$UI_X$UI_BOLD"
        ;;
      cxx) UI_LABEL_STYLE="$UI_INK$UI_BOLD" ;;
      *) UI_LABEL_STYLE=$UI_INK ;;
    esac
    UI_LEAD="$UI_LEAD$UI_LABEL_STYLE$UI_ROW_LABEL$UI_R$(printf "%$((UI_LABEL_W - ${#UI_ROW_LABEL} + 2))s" '')"
    if [ "$UI_VW" -gt 0 ]; then
      ui_cut "$UI_ROW_VER" "$UI_VW"
      UI_LEAD="$UI_LEAD$UI_INK$UI_X$UI_R$(printf "%$((UI_VW - UI_X_W + 2))s" '')"
    fi
    case "$UI_ROW_STATE" in
      wait)
        ui_cl "$UI_LEAD" "$UI_INDENT"
        ;;
      run)
        UI_RUN_TEXT=$UI_ROW_PHASE
        UI_RUN_TIME=
        if [ "$UI_STILL" = "0" ] && [ -n "$UI_NOW" ] && [ -n "$UI_ROW_T0" ] && [ $((UI_NOW - UI_ROW_T0)) -ge 3 ]; then
          ui_elapsed $((UI_NOW - UI_ROW_T0))
          UI_RUN_TIME=$UI_X
        fi
        if [ -n "$UI_RUN_TIME" ]; then
          ui_cut "$UI_RUN_TEXT" $((UI_STATUS_W - 3 - ${#UI_RUN_TIME}))
          ui_cl "$UI_LEAD$UI_INK$UI_X$UI_R$UI_DIM$UI_SEP$UI_RUN_TIME$UI_R" $((UI_INDENT + UI_X_W + 3 + ${#UI_RUN_TIME}))
        else
          ui_cut "$UI_RUN_TEXT" "$UI_STATUS_W"
          ui_cl "$UI_LEAD$UI_INK$UI_X$UI_R" $((UI_INDENT + UI_X_W))
        fi
        ;;
      *)
        ui_row_status "$UI_LEAD" "$UI_INDENT" "$UI_ROW_STATUS" "$UI_STATUS_W" "$1"
        ;;
    esac
  done
}

# ui_card_compose live|final: the whole card, then its line count.
ui_card_compose() {
  UI_N=0
  UI_NOW=
  if [ "$1" = "final" ]; then
    UI_NOW=$UI_T_END
  elif [ "$UI_STILL" = "0" ]; then
    UI_NOW=$(date +%s 2>/dev/null) || UI_NOW=
    case "$UI_NOW" in
      ''|*[!0-9]*) UI_NOW= ;;
    esac
  fi
  ui_cedge "$UI_BOX_TL" "$UI_BOX_TR"

  # Title: the verdict at the right (TD-1). With the wordmark above, the
  # title is the host; otherwise CXX / SETUP, and the host leads the facts.
  if [ "$1" = "final" ]; then
    case "$UI_VERDICT" in
      ready) UI_CHIP="$UI_OK$UI_BOLD$UI_G_OK Ready$UI_R" UI_CHIP_W=7 ;;
      attention) UI_CHIP="$UI_WARN$UI_BOLD$UI_G_WARN Needs attention$UI_R" UI_CHIP_W=17 ;;
      *) UI_CHIP="$UI_FAIL$UI_BOLD$UI_G_FAIL Incomplete$UI_R" UI_CHIP_W=12 ;;
    esac
    if [ "$UI_UTF8" != "1" ] && [ "$UI_VERDICT" = "ready" ]; then UI_CHIP_W=8; fi
  else
    UI_CHIP_G=$UI_G_DOT
    if [ "$UI_STILL" = "0" ]; then
      ui_spin
      UI_CHIP_G=$UI_X
    fi
    UI_CHIP="$UI_INFO$UI_BOLD$UI_CHIP_G Installing$UI_R"
    UI_CHIP_W=12
  fi
  if [ "$UI_HERO" = "1" ]; then
    ui_cut "$UI_HOST" $((UI_INNER - UI_CHIP_W - 1))
    UI_TITLE="$UI_INK$UI_BOLD$UI_X$UI_R"
    UI_TITLE_W=$UI_X_W
  else
    UI_TITLE="$UI_CODEX${UI_BOLD}CXX$UI_R$UI_DIM  /  $UI_R${UI_BOLD}SETUP$UI_R"
    UI_TITLE_W=13
  fi
  ui_cl "$UI_TITLE$(printf "%$((UI_INNER - UI_TITLE_W - UI_CHIP_W))s" '')$UI_CHIP" "$UI_INNER"

  # The sentence: what the run adds up to.
  if [ "$1" = "final" ]; then
    UI_LEAD=
    UI_LEAD_W=0
    ui_cwrap "$UI_SENTENCE" "$UI_INNER" 0
  else
    UI_DONE_N=0
    for UI_ID in $UI_ROW_IDS; do
      eval "UI_ROW_STATE=\$UI_ROW_${UI_ID}_STATE"
      if [ "$UI_ROW_STATE" = "done" ]; then UI_DONE_N=$((UI_DONE_N + 1)); fi
    done
    UI_LINE="$UI_DONE_N of $UI_ROW_COUNT steps finished."
    ui_cl "$UI_LINE" "${#UI_LINE}"
  fi

  # The facts: host (without the wordmark), engines, bin, elapsed time. The
  # bin path gives way first (keeping its tail), then the host.
  UI_FX_TIME=
  if [ -n "$UI_NOW" ] && [ -n "$UI_T0" ]; then
    ui_elapsed $((UI_NOW - UI_T0))
    UI_FX_TIME=$UI_X
  fi
  UI_FX_HOST=
  if [ "$UI_HERO" = "0" ]; then UI_FX_HOST=$UI_HOST; fi
  UI_FX_BIN=$UI_BIN
  UI_FX_FIXED=${#INSTALL_LABEL}
  UI_FX_N=1
  for UI_FX in "$UI_FX_HOST" "$UI_FX_BIN" "$UI_FX_TIME"; do
    if [ -n "$UI_FX" ]; then UI_FX_N=$((UI_FX_N + 1)); fi
  done
  UI_FX_FIXED=$((UI_FX_FIXED + ${#UI_FX_TIME} + (UI_FX_N - 1) * UI_FACT_SEP_W))
  UI_FX_ROOM=$((UI_INNER - UI_FX_FIXED - ${#UI_FX_HOST}))
  UI_FX_BIN_W=${#UI_FX_BIN}
  if [ "$UI_FX_BIN_W" -gt "$UI_FX_ROOM" ]; then
    if [ "$UI_FX_ROOM" -ge 12 ]; then
      ui_cut "$UI_FX_BIN" "$UI_FX_ROOM" left
      UI_FX_BIN=$UI_X
      UI_FX_BIN_W=$UI_X_W
    else
      UI_FX_BIN=
      UI_FX_BIN_W=0
      UI_FX_FIXED=$((UI_FX_FIXED - UI_FACT_SEP_W))
    fi
  fi
  UI_FX_HOST_W=${#UI_FX_HOST}
  UI_FX_ROOM=$((UI_INNER - UI_FX_FIXED - UI_FX_BIN_W))
  if [ -n "$UI_FX_HOST" ] && [ "$UI_FX_HOST_W" -gt "$UI_FX_ROOM" ]; then
    if [ "$UI_FX_ROOM" -lt 8 ]; then UI_FX_ROOM=8; fi
    ui_cut "$UI_FX_HOST" "$UI_FX_ROOM"
    UI_FX_HOST=$UI_X
    UI_FX_HOST_W=$UI_X_W
  fi
  UI_FACTS=
  UI_FACTS_W=0
  for UI_FX in host engines bin time; do
    case "$UI_FX" in
      host) UI_FX_V=$UI_FX_HOST UI_FX_W=$UI_FX_HOST_W ;;
      engines) UI_FX_V=$INSTALL_LABEL UI_FX_W=${#INSTALL_LABEL} ;;
      bin) UI_FX_V=$UI_FX_BIN UI_FX_W=$UI_FX_BIN_W ;;
      *) UI_FX_V=$UI_FX_TIME UI_FX_W=${#UI_FX_TIME} ;;
    esac
    if [ -z "$UI_FX_V" ]; then continue; fi
    if [ -n "$UI_FACTS" ]; then
      UI_FACTS="$UI_FACTS$UI_FACT_SEP"
      UI_FACTS_W=$((UI_FACTS_W + UI_FACT_SEP_W))
    fi
    UI_FACTS="$UI_FACTS$UI_FX_V"
    UI_FACTS_W=$((UI_FACTS_W + UI_FX_W))
  done
  ui_cl "$UI_DIM$UI_FACTS$UI_R" "$UI_FACTS_W"

  ui_cdivider Steps
  ui_card_rows "$1"

  if [ "$1" = "final" ] && [ "$UI_GUIDE_N" -gt 0 ]; then
    ui_cdivider Guidance
    UI_GI=0
    UI_GUIDE_REST=$UI_GUIDE
    while [ -n "$UI_GUIDE_REST" ]; do
      UI_GITEM=${UI_GUIDE_REST%%"$UI_NL"*}
      UI_GUIDE_REST=${UI_GUIDE_REST#*"$UI_NL"}
      UI_GI=$((UI_GI + 1))
      UI_LEAD="$UI_WARN$UI_BOLD$UI_GI$UI_R  "
      UI_LEAD_W=$((${#UI_GI} + 2))
      ui_citem "${UI_GITEM%%"$UI_TAB"*}" "${UI_GITEM#*"$UI_TAB"}" $((UI_INNER - UI_LEAD_W)) "$UI_LEAD_W"
    done
  fi

  if [ "$1" = "final" ] && [ "$UI_VERDICT" != "incomplete" ]; then
    ui_cdivider Next
    UI_ENGINES_N=0
    for UI_ID in codex claude grok kimi; do
      case " $UI_ROW_IDS " in
        *" $UI_ID "*) UI_ENGINES_N=$((UI_ENGINES_N + 1)) ;;
      esac
    done
    UI_CMD_W=8
    if [ "$UI_ENGINES_N" = "1" ]; then UI_CMD_W=11; fi
    UI_DOCTORS=
    for UI_ID in codex claude grok kimi; do
      case " $UI_ROW_IDS " in
        *" $UI_ID "*) ;;
        *) continue ;;
      esac
      ui_prefix_of "$UI_ID"
      UI_PFX=$UI_X
      ui_persona "$UI_ID"
      UI_PSTYLE="$UI_X$UI_BOLD"
      eval "UI_ROW_LABEL=\$UI_ROW_${UI_ID}_LABEL"
      UI_LINE="Start $UI_ROW_LABEL"
      ui_cl "$UI_PSTYLE$UI_PFX$UI_R$UI_INK run$UI_R$(printf "%$((UI_CMD_W - 7 + 2))s" '')$UI_LINE" $((UI_CMD_W + 2 + ${#UI_LINE}))
      if [ "$UI_ENGINES_N" = "1" ]; then
        UI_LINE="Verify $UI_ROW_LABEL setup"
        ui_cl "$UI_PSTYLE$UI_PFX$UI_R$UI_INK doctor$UI_R$(printf "%$((UI_CMD_W - 10 + 2))s" '')$UI_LINE" $((UI_CMD_W + 2 + ${#UI_LINE}))
      fi
      if [ -n "$UI_DOCTORS" ]; then UI_DOCTORS="$UI_DOCTORS,"; fi
      UI_DOCTORS="$UI_DOCTORS $UI_PFX doctor"
    done
    UI_LEAD=
    UI_LEAD_W=0
    if [ "$UI_ENGINES_N" -gt 1 ]; then
      ui_cwrap "Check a setup any time:$UI_DOCTORS" "$UI_INNER" 0 "$UI_DIM"
    fi
    if [ "$UI_NEXT_NATIVE" = "1" ]; then
      ui_cwrap "Open a new shell to activate the native commands." "$UI_INNER" 0 "$UI_DIM"
    fi
    if [ "$UI_NEXT_PATH" = "1" ]; then
      ui_ascii "$BIN_ROOT"
      UI_LEAD=
      UI_LEAD_W=0
      # $PATH must remain literal for the parent shell.
      # shellcheck disable=SC2016
      ui_citem "Before running:" "export PATH=\"$UI_ASCII:\$PATH\"" $((UI_INNER - 2)) 2
    fi
  fi

  ui_cedge "$UI_BOX_BL" "$UI_BOX_BR"
  printf '%s' "$UI_N"
}

# ---- settling ---------------------------------------------------------------

# ui_engine_list: the installed engines' names as a sentence ("Codex and
# Claude") in UI_X, with the verb's number in UI_ARE.
ui_engine_list() {
  UI_EL=
  UI_EL_N=0
  for UI_ID in codex claude grok kimi; do
    case " $UI_ROW_IDS " in
      *" $UI_ID "*) ;;
      *) continue ;;
    esac
    UI_EL_N=$((UI_EL_N + 1))
  done
  UI_EL_I=0
  for UI_ID in codex claude grok kimi; do
    case " $UI_ROW_IDS " in
      *" $UI_ID "*) ;;
      *) continue ;;
    esac
    UI_EL_I=$((UI_EL_I + 1))
    eval "UI_EL_NAME=\$UI_ROW_${UI_ID}_LABEL"
    if [ "$UI_EL_I" = "1" ]; then
      UI_EL=$UI_EL_NAME
    elif [ "$UI_EL_I" = "$UI_EL_N" ]; then
      UI_EL="$UI_EL and $UI_EL_NAME"
    else
      UI_EL="$UI_EL, $UI_EL_NAME"
    fi
  done
  UI_X=$UI_EL
  UI_ARE=is
  if [ "$UI_EL_N" -gt 1 ]; then UI_ARE=are; fi
}

# ui_settle ready|incomplete: the card's last frame. The verdict is the exit
# status: Incomplete exits non-zero, Ready and Needs attention exit 0, and
# Needs attention means Guidance lists a step for the operator.
ui_settle() {
  if [ "$UI_LIVE" != "1" ]; then return 0; fi
  ui_painter_stop
  UI_T_END=$(date +%s 2>/dev/null) || UI_T_END=
  case "$UI_T_END" in
    ''|*[!0-9]*) UI_T_END= ;;
  esac
  ui_engine_list
  if [ "$1" = "incomplete" ]; then
    UI_VERDICT=incomplete
    UI_SENTENCE=
    if [ -n "$UI_ABORT_ROW" ]; then
      case "$UI_ABORT_STATUS" in
        130|143) UI_SENTENCE="Setup was interrupted at $UI_ABORT_ROW." ;;
        *) UI_SENTENCE="Setup stopped at $UI_ABORT_ROW (exit $UI_ABORT_STATUS)." ;;
      esac
    else
      for UI_ID in $UI_ROW_IDS; do
        eval "UI_ROW_TONE=\$UI_ROW_${UI_ID}_TONE UI_ROW_LABEL=\$UI_ROW_${UI_ID}_LABEL"
        if [ "$UI_ROW_TONE" != "fail" ]; then continue; fi
        case "$UI_ID" in
          config) UI_SENTENCE="The signed configuration could not be loaded." ;;
          cxx) UI_SENTENCE="cxx could not be installed." ;;
          native) UI_SENTENCE="Native commands were not prepared." ;;
          sched) UI_SENTENCE="The maintenance schedule could not be installed." ;;
          maint) UI_SENTENCE="Maintenance did not finish." ;;
          *) UI_SENTENCE="$UI_ROW_LABEL is not available." ;;
        esac
        break
      done
      if [ -z "$UI_SENTENCE" ]; then UI_SENTENCE="Setup stopped before every requested component was ready."; fi
      UI_SENTENCE="$UI_SENTENCE Installed CLIs may still work."
    fi
  elif [ "$UI_GUIDE_N" -gt 0 ]; then
    UI_VERDICT=attention
    UI_NEED="1 step needs you."
    if [ "$UI_GUIDE_N" -gt 1 ]; then UI_NEED="$UI_GUIDE_N steps need you."; fi
    UI_SENTENCE="$UI_X $UI_ARE installed. $UI_NEED"
  else
    UI_VERDICT=ready
    UI_SENTENCE="$UI_X $UI_ARE installed and ready."
  fi
  ui_card_paint final
  printf '%s[?25h' "$UI_ESC"
  exec 2>&8 8>&-
  UI_LIVE=0
  UI_SETTLED=1
  # Below the card: what explains a failure, then the notices that waited.
  if [ -s "$UI_DIAG_LOG" ]; then cat "$UI_DIAG_LOG" >&2; fi
  # Whatever else wrote to stderr while the card ran is shown, never dropped.
  if [ -s "$UI_STRAY_LOG" ]; then
    printf '  %s%s%s\n' "$UI_BOLD" "Details" "$UI_RESET" >&2
    ui_print_log "$UI_STRAY_LOG" >&2
  fi
  if [ -s "$UI_BELOW_LOG" ]; then cat "$UI_BELOW_LOG"; fi
}

# ui_abort STATUS: the installer is leaving before its result. The step that
# was running failed (or was interrupted), the steps after it never ran.
# Invoked from on_exit, which the EXIT trap calls.
# shellcheck disable=SC2329
ui_abort() {
  if [ "$UI_LIVE" != "1" ]; then return 0; fi
  ui_painter_stop
  UI_ABORT_STATUS=$1
  UI_ABORT_WORD=failed
  case "$1" in
    130|143) UI_ABORT_WORD=interrupted ;;
  esac
  for UI_ID in $UI_ROW_IDS; do
    eval "UI_ROW_STATE=\$UI_ROW_${UI_ID}_STATE UI_ROW_LABEL=\$UI_ROW_${UI_ID}_LABEL"
    case "$UI_ROW_STATE" in
      run)
        eval "UI_ROW_${UI_ID}_STATE=done UI_ROW_${UI_ID}_TONE=fail UI_ROW_${UI_ID}_STATUS=$UI_ABORT_WORD"
        UI_ABORT_ROW=$UI_ROW_LABEL
        ;;
      wait)
        eval "UI_ROW_${UI_ID}_STATE=done UI_ROW_${UI_ID}_TONE=info UI_ROW_${UI_ID}_STATUS='not started'"
        ;;
    esac
  done
  if [ -z "$UI_ABORT_ROW" ]; then UI_ABORT_ROW="an early step"; fi
  ui_guide "This single-use installer was consumed. Fix the cause, then mint and run a fresh installer."
  ui_settle incomplete
}
