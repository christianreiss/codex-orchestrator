for argument in "$@"; do
  case "$argument" in
    -h|--help|--wrapper-help)
      printf '%s\n' 'Usage: sh installer.sh' 'Installs the managed cxx wrapper and assigned engines.' 'Help performs no installation or network requests.'
      exit 0 ;;
  esac
done
if [ "$#" -ne 0 ]; then
  printf '%s\n' 'Unsupported installer arguments. Use --help; no installation was started.' >&2
  exit 2
fi
