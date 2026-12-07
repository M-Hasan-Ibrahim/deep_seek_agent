# bash completion for eazen-agent
# Install: eazen-agent --completions bash > ~/.local/share/bash-completion/completions/eazen-agent
_eazen_agent() {
  local cur prev opts
  cur="${COMP_WORDS[COMP_CWORD]}"
  prev="${COMP_WORDS[COMP_CWORD-1]}"
  opts="--default --temporary --set-default --remove-default --store --label -m --model --plan --mode --trusted -c --continue -s --session --run --api-key-file --api-key-stdin --list-models --doctor --completions --purge-data --allow-root --no-color -v --version -h --help"
  case "$prev" in
    -m|--model) COMPREPLY=( $(compgen -W "deepseek-flash deepseek-v4-pro" -- "$cur") ); return ;;
    --mode) COMPREPLY=( $(compgen -W "readonly approval trusted" -- "$cur") ); return ;;
    --store) COMPREPLY=( $(compgen -W "auto secret-service vault" -- "$cur") ); return ;;
    --completions) COMPREPLY=( $(compgen -W "bash zsh" -- "$cur") ); return ;;
    --api-key-file) COMPREPLY=( $(compgen -f -- "$cur") ); return ;;
    -s|--session|--run|--label) return ;;
  esac
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$opts" -- "$cur") )
  else
    COMPREPLY=( $(compgen -d -- "$cur") )
  fi
}
complete -o filenames -F _eazen_agent eazen-agent
