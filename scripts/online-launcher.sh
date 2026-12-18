# Included in Zy-Mail-install.sh by build-online-bootstrap.js.
online_install() (
  caller_path=${PATH:-}
  PATH=/usr/bin:/bin:/usr/sbin:/sbin
  export PATH
  umask 077

  json=0
  for argument in "$@"; do
    if [ "$argument" = --json ]; then json=1; fi
  done
  tty_err=0
  use_color=0
  if [ "$json" -eq 0 ] && [ -t 2 ]; then
    tty_err=1
    if [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != dumb ]; then use_color=1; fi
  fi
  fail() {
    status=${3:-failed}
    exit_code=${4:-1}
    if [ "$json" -eq 1 ]; then
      printf '{"schema_version":1,"status":"%s","code":"%s","message":"%s","data":{},"exit_code":%s}\n' "$status" "$1" "$2" "$exit_code"
    elif [ "$use_color" -eq 1 ]; then
      if [ "$tty_err" -eq 1 ]; then printf '\r\033[2K' >&2; fi
      printf '\033[31m  ✖ %s\033[39m\n' "$2" >&2
    else
      if [ "$tty_err" -eq 1 ]; then printf '\r\033[2K' >&2; fi
      printf '  ✖ %s\n' "$2" >&2
    fi
    exit "$exit_code"
  }

  banner() {
    if [ "$json" -ne 0 ]; then return; fi
    if [ "$use_color" -eq 1 ]; then
      printf '\n\033[36m✦\033[39m \033[1mZy-Mail 在线安装与更新\033[22m\n  \033[2m自动准备运行环境 · 下载并校验安装包 · 启动本地邮件工作台（中途中断可重跑续装）\033[22m\n\n' >&2
    else
      printf '✦ Zy-Mail 在线安装与更新 — 自动准备运行环境 · 下载并校验安装包 · 启动本地邮件工作台（中途中断可重跑续装）\n' >&2
    fi
  }

  progress() {
    if [ "$json" -eq 0 ]; then printf '  · %s\n' "$1" >&2; fi
  }

  progress_wait() {
    if [ "$json" -ne 0 ]; then return; fi
    if [ "$tty_err" -eq 1 ]; then
      if [ "$use_color" -eq 1 ]; then
        printf '  \033[36m⠋\033[39m %s' "$1" >&2
      else
        printf '  … %s' "$1" >&2
      fi
    else
      printf '  · %s\n' "$1" >&2
    fi
  }

  progress_done() {
    if [ "$json" -ne 0 ]; then return; fi
    if [ "$tty_err" -eq 1 ]; then
      if [ "$use_color" -eq 1 ]; then
        printf '\r\033[2K  \033[32m✔\033[39m %s\n' "$1" >&2
      else
        printf '\r\033[2K  ✔ %s\n' "$1" >&2
      fi
    else
      printf '  ✔ %s\n' "$1" >&2
    fi
  }

  online=0 json_count=0 help=0
  for argument in "$@"; do
    case "$argument" in
      --online) online=$((online + 1)) ;;
      --json) json_count=$((json_count + 1)) ;;
      --help|-h) help=$((help + 1)) ;;
      *) fail INPUT_INVALID '不支持该参数。直接运行 sh ./Zy-Mail-install.sh 即可安装，或使用 --help 查看说明、--json 输出 JSON。' ;;
    esac
  done
  if [ "$online" -ne 1 ] || [ "$((json_count + help))" -gt 1 ]; then
    fail INPUT_INVALID '安装参数重复或不能同时使用（--json 与 --help 请择一使用）。'
  fi
  if [ "$help" -eq 1 ]; then
    printf '%s\n' \
      'Usage: sh Zy-Mail-install.sh [--json | --help]' \
      '' \
      'Zy-Mail 一键在线安装与更新脚本 (macOS / Linux)' \
      '自动检查或准备本机运行环境，下载并校验签名安装包，引导完成邮箱配置并启动本地工作台。' \
      '' \
      '常用方式：' \
      '  sh ./Zy-Mail-install.sh          交互式安装或升级（推荐，中途中断可随时重跑续装）' \
      '  sh ./Zy-Mail-install.sh --json   以单行 JSON 输出安装结果（供自动化或排障使用）' \
      '  sh ./Zy-Mail-install.sh --help   显示本帮助说明'
    exit 0
  fi

  os=$(uname -s)
  case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64) arch=x64 ;;
    *) fail UPDATE_PLATFORM_UNSUPPORTED '当前处理器没有受管 Node.js 安装包。' ;;
  esac
  case "$os" in
    Darwin) platform=darwin ;;
    Linux) platform=linux ;;
    *) fail UPDATE_PLATFORM_UNSUPPORTED '当前系统没有受管 Node.js 安装包。' ;;
  esac
  # @NODE_PINS@

  hash_file() {
    if [ "$platform" = darwin ]; then
      sum=$(env -i PATH="$PATH" /usr/bin/shasum -a 256 <"$1") || return 1
    else
      sum=$(env -i PATH="$PATH" sha256sum <"$1") || return 1
    fi
    printf '%.64s\n' "$sum"
  }

  managed_entry() {
    [ ! -L "$1" ] || return 2
    if [ "$platform" = darwin ]; then
      metadata=$(stat -f '%u %Lp %z' -- "$1" 2>/dev/null)
    else
      metadata=$(stat -c '%u %a %s' -- "$1" 2>/dev/null)
    fi
    if [ $? -ne 0 ]; then
      [ ! -e "$1" ] && [ ! -L "$1" ] && [ -x "${1%/*}/" ] && return 1
      return 2
    fi
    [ "$metadata" != "${metadata#"$managed_owner "}" ] || return 2
    mode=${metadata#* }; mode=${mode% *}
    case "$mode" in *[2367][0-7]|*[2367]) return 2 ;; esac
    if [ "$platform" = darwin ]; then
      acl=$(LC_ALL=C ls -lde -- "$1" 2>/dev/null) || return 2
      printf '%s\n' "$acl" | LC_ALL=C awk '
        NR == 1 { next }
        !/^[[:space:]]*[0-9]+: .+ (allow|deny) [a-z_,]+$/ { exit 1 }
        / allow [a-z_,]+$/ {
          count = split($NF, rights, ",")
          for (i=1; i<=count; i++)
            if (rights[i] !~ /^(read|list|search|execute|readattr|readextattr|readsecurity|synchronize|file_inherit|directory_inherit|limit_inherit|only_inherit|inherited)$/) exit 1
        }' || return 2
    fi
  }

  # POSIX awk performs a bounded JSON preflight without a JSON utility or
  # runtime installation. Node repeats policy validation before registry IO.
  preflight_managed_json() {
    LC_ALL=C awk -v fields="$managed_policy_fields" '
      function bad() { exit 2 }
      function whitespace(   c) { while ((c=substr(text,p,1)) != "" && c ~ /[ \t\r\n]/) p++ }
      function hex4(   i,j,n) {
        n=0
        for(i=0;i<4;i++) {
          j=index("0123456789abcdef",tolower(substr(text,p++,1)))
          if(j<1) bad()
          n=n*16+j-1
        }
        return n
      }
      function utf8(n) {
        if (n<128) return sprintf("%c",n)
        if (n<2048) return sprintf("%c%c",192+int(n/64),128+n%64)
        if (n<65536) return sprintf("%c%c%c",224+int(n/4096),128+int(n/64)%64,128+n%64)
        return sprintf("%c%c%c%c",240+int(n/262144),128+int(n/4096)%64,128+int(n/64)%64,128+n%64)
      }
      function string(   c,out,n,low) {
        if (substr(text,p++,1)!="\"") bad()
        while ((c=substr(text,p++,1))!="\"") {
          if (c=="" || c ~ /[[:cntrl:]]/) bad()
          if (c=="\\") {
            c=substr(text,p++,1)
            if (c=="u") {
              n=hex4()
              if (n>=55296 && n<56320) {
                if (substr(text,p,2)!="\\u") bad()
                p+=2; low=hex4()
                if (low<56320 || low>=57344) bad()
                n=65536+(n-55296)*1024+low-56320
              } else if (n==0 || (n>=56320 && n<57344)) bad()
              c=utf8(n)
            } else if (c=="n") c="\n"
            else if (c=="r") c="\r"
            else if (c=="t") c="\t"
            else if (c=="b") c="\b"
            else if (c=="f") c="\f"
            else if (c!="\"" && c!="/" && c!="\\") bad()
          }
          out=out c
        }
        return out
      }
      function key_map(name) { return name=="trusted_keys" || name=="channel_trusted_keys" }
      function value(depth,section,   c,id,k,sep,endmark,object,members) {
        if (depth>16) bad()
        whitespace(); c=substr(text,p,1); scalar=""
        if (c=="\"") { scalar=string(); return "string" }
        if (c=="{" || c=="[") {
          object=(c=="{"); endmark=(object?"}":"]"); id=++serial
          p++; whitespace()
          if (substr(text,p,1)!=endmark) while (1) {
            if (object) {
              k=string()
              if (seen[id,k]++) bad()
              whitespace()
              if (substr(text,p++,1)!=":") bad()
            }
            sep=value(depth+1,k)
            members++
            if (depth==0 && object) { types[k]=sep; vals[k]=scalar; count++ }
            if (depth==1 && object && key_map(section)) {
              if (sep!="string" || k !~ /^[A-Za-z0-9._-]+$/ || length(k)>64 ||
                scalar !~ /^-----BEGIN PUBLIC KEY-----\r?\nMCowBQYDK2VwAyEA[A-Za-z0-9+\/=\r\n]+-----END PUBLIC KEY-----(\r?\n)?$/) bad()
            }
            whitespace(); c=substr(text,p,1)
            if (c==endmark) break
            if (c!=",") bad()
            p++; whitespace()
          }
          if (depth==1 && object && key_map(section) && (members<1 || members>16)) bad()
          p++; return object?"object":"array"
        }
        if (substr(text,p,4)=="true" || substr(text,p,5)=="false") {
          scalar=(substr(text,p,4)=="true"?"true":"false"); p+=length(scalar); return "boolean"
        }
        if (substr(text,p,4)=="null") { p+=4; return "null" }
        if (match(substr(text,p),/^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/)) {
          scalar=substr(text,p,RLENGTH); p+=RLENGTH; return "number"
        }
        bad()
      }
      function local_path(v) {
        return v ~ /^\/[^\/]/ && v !~ /[[:cntrl:]:]|\/\/|\/\.\.?(\/|$)|\/$/
      }
      { text=text $0 "\n"; if (length(text)>32769) bad() }
      END {
        p=1
        if (value(0,"")!="object") bad()
        whitespace()
        if (p<=length(text) || types["enabled"]!="boolean") bad()
        n=split(fields, keys, " ")
        for (i=1;i<=n;i++) allowed[keys[i]]=1
        for (key in types) if (!(key in allowed)) bad()
        if (count==1 && vals["enabled"]=="false") { print "DISABLED"; exit }
        if (types["channel"]!="string" || types["index_tag"]!="string" ||
          types["registry_url"]!="string" || types["trusted_keys"]!="object") bad()
        if (vals["channel"]=="development") {
          if (vals["index_tag"]!="dev" && vals["index_tag"]!="latest") bad()
        } else if (vals["channel"]!="production" || (vals["index_tag"]!="pilot" && vals["index_tag"]!="stable")) bad()
        if (("node_path" in types)!=("npm_path" in types)) bad()
        if (("node_path" in types) && (types["node_path"]!="string" || types["npm_path"]!="string" ||
          !local_path(vals["node_path"]) || !local_path(vals["npm_path"]))) bad()
        if ("registry_transport" in types && vals["registry_transport"]!="https-only" &&
          vals["registry_transport"]!="managed-http-readonly") bad()
        http=vals["registry_transport"]=="managed-http-readonly"
        expectedScheme=http?"http":"https"
        url=vals["registry_url"]
        if (url !~ ("^" expectedScheme "://") || url ~ /[[:space:]\\?#%]/) bad()
        sub("^[a-z]+://","",url)
        segments=split(url,parts,"/")
        if (parts[1]=="" || parts[1] ~ /@/) bad()
        for (i=2;i<=segments;i++) {
          if (i==segments && parts[i]=="") continue
          if (parts[i] !~ /^[A-Za-z0-9@._~-]+$/ || parts[i]=="." || parts[i]=="..") bad()
        }
        for (key in types) {
          if (types[key]=="null") continue
          if (key=="credential" && types[key]!="object") bad()
          if ((key=="proxy" || key=="dependency_registry_url" || key=="chromium_mirror_url") && types[key]!="string") bad()
          if (key=="ca_file" && (types[key]!="string" || !local_path(vals[key]))) bad()
          if ((key=="revoked_key_ids" || key=="revoked_index_sha256") && types[key]!="array") bad()
        }
        if (("profile_id" in types) && (types["profile_id"]!="string" ||
             vals["profile_id"] !~ /^[A-Za-z0-9._-]+$/ || length(vals["profile_id"])>64)) bad()
        if (http && (vals["channel"]!="production" || types["profile_id"]!="string" ||
            types["channel_trusted_keys"]!="object" || types["trust_epoch"]!="number" ||
            vals["trust_epoch"]<1 || vals["trust_epoch"]>9007199254740991 || int(vals["trust_epoch"])!=vals["trust_epoch"] ||
            types["min_sequence"]!="number" || types["min_app_version"]!="string" ||
            vals["min_sequence"]<1 || vals["min_sequence"]>9007199254740991 || int(vals["min_sequence"])!=vals["min_sequence"] ||
            vals["min_app_version"] !~ /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/ ||
            types["trust_not_after"]!="string" || (("credential" in types) && types["credential"]!="null") ||
            (("proxy" in types) && types["proxy"]!="null") || (("ca_file" in types) && types["ca_file"]!="null"))) bad()
        if (!http && ("channel_trusted_keys" in types || "trust_epoch" in types || "min_sequence" in types ||
          "min_app_version" in types || "trust_not_after" in types || "revoked_key_ids" in types || "revoked_index_sha256" in types)) bad()
        if (vals["enabled"]=="false") { print "DISABLED"; exit }
        print "ENABLED"; print vals["node_path"]; print vals["npm_path"]
      }' "$1"
  }

  read_managed_policy() (
    policy_failure() { printf '%s\n' "$1"; exit 1; }
    managed_owner=0
    case "$platform" in
      darwin) managed_file='/Library/Application Support/Zy-Mail/updates.json' ;;
      linux) managed_file='/etc/zy-mail/updates.json' ;;
    esac
    managed_entry / && [ -d / ] && [ -x / ] || policy_failure UPDATE_CONFIG_UNTRUSTED
    current=
    components=${managed_file#/}
    while [ -n "$components" ]; do
      current="$current/${components%%/*}"
      if managed_entry "$current"; then
        if [ "$current" = "$managed_file" ]; then
          [ -f "$current" ] && [ -r "$current" ] || policy_failure UPDATE_CONFIG_UNTRUSTED
          break
        fi
        [ -d "$current" ] && [ -x "$current" ] || policy_failure UPDATE_CONFIG_UNTRUSTED
      else
        [ "$?" -eq 1 ] || policy_failure UPDATE_CONFIG_UNTRUSTED
        if [ "$managed_policy_required" -eq 1 ]; then
          policy_failure UPDATE_DEVICE_POLICY_REQUIRED
        fi
        printf 'missing\n'
        return
      fi
      case "$components" in */*) components=${components#*/} ;; *) components= ;; esac
    done
    bytes=${metadata##* }
    [ "$bytes" -ge 1 ] && [ "$bytes" -le 32768 ] || policy_failure UPDATE_CONFIG_INVALID
    policy_sha=$(hash_file "$managed_file") || policy_failure UPDATE_CONFIG_UNTRUSTED
    policy_result=$(preflight_managed_json "$managed_file" 2>/dev/null) || policy_failure UPDATE_CONFIG_INVALID
    [ "$policy_sha" = "$(hash_file "$managed_file")" ] || policy_failure UPDATE_CONFIG_UNTRUSTED
    if [ "$policy_result" = DISABLED ]; then
      policy_failure UPDATE_NOT_CONFIGURED
    fi
    {
      IFS= read -r enabled && [ "$enabled" = ENABLED ] || policy_failure UPDATE_CONFIG_INVALID
      IFS= read -r managed_node || managed_node=
      IFS= read -r managed_npm || managed_npm=
    } <<ZYMAIL_MANAGED_POLICY
$policy_result
ZYMAIL_MANAGED_POLICY
    if [ -n "$managed_node" ]; then
      [ -f "$managed_node" ] && [ -x "$managed_node" ] && [ -f "$managed_npm" ] && [ -x "$managed_npm" ] ||
        policy_failure UPDATE_TOOLCHAIN_INVALID
    fi
    printf '%s\n%s\n%s\n' "$policy_sha" "$managed_node" "$managed_npm"
  )

  report_policy_failure() {
    case "$1" in
      UPDATE_DEVICE_POLICY_REQUIRED)
        fail "$1" '请由管理员下发受管更新策略，或从企业软件中心领取安装包。' needs_user_action 10 ;;
      UPDATE_NOT_CONFIGURED)
        fail "$1" '在线安装与更新已由管理员停用。请使用本机 Zy-Mail，或通过企业软件中心领取更新。' needs_user_action 10 ;;
      UPDATE_TOOLCHAIN_INVALID)
        fail "$1" '管理员指定的 Node.js 或 npm 无法运行，请联系管理员核对运行环境。' ;;
      UPDATE_CONFIG_INVALID)
        fail "$1" '管理员下发的 Zy-Mail 更新策略格式无效，请联系管理员核对 updates.json。' ;;
      *)
        fail UPDATE_CONFIG_UNTRUSTED '无法验证本机管理员下发的 Zy-Mail 更新策略，请联系管理员核对 updates.json。' ;;
    esac
  }

  has_retained_update() {
    # Only the locked bootstrap can authorize recovery from the journal.
    data_home=${ZYMAIL_HOME:-${HOME:-}/.zymail}
    retained="$data_home/data/online-update/transaction.json"
    case "$data_home" in /*) ;; *) return 1 ;; esac
    [ ! -L "$retained" ] && [ -f "$retained" ] && [ -r "$retained" ] || return 1
    if [ "$platform" = darwin ]; then retained_size=$(stat -f '%z' -- "$retained" 2>/dev/null) || return 1
    else retained_size=$(stat -c '%s' -- "$retained" 2>/dev/null) || return 1
    fi
    [ "$retained_size" -ge 1 ] && [ "$retained_size" -le 32768 ]
  }

  policy_sha=missing
  managed_node=
  managed_npm=
  local_recovery=0
  if policy_result=$(read_managed_policy); then
    {
      IFS= read -r policy_sha
      IFS= read -r managed_node || managed_node=
      IFS= read -r managed_npm || managed_npm=
    } <<ZYMAIL_MANAGED_RESULT
$policy_result
ZYMAIL_MANAGED_RESULT
  else
    has_retained_update || report_policy_failure "$policy_result"
    local_recovery=1
  fi

  case "${HOME:-}" in
    /*) home=$(CDPATH= cd -P -- "$HOME" && pwd) || fail UPDATE_TOOLCHAIN_INVALID '无法读取当前用户主目录（HOME），请确认终端环境正常后重试。' ;;
    *) fail UPDATE_TOOLCHAIN_INVALID '无法读取当前用户主目录（HOME），请确认终端环境正常后重试。' ;;
  esac
  root="$home/.local/share/zy-mail/toolchain"
  for directory in "$home/.local" "$home/.local/share" "$home/.local/share/zy-mail" "$root"; do
    if [ -L "$directory" ]; then
      fail UPDATE_TOOLCHAIN_INVALID '本地运行环境目录（~/.local/share/zy-mail）不能是符号链接，请检查目录权限与路径。'
    fi
    if [ ! -d "$directory" ] && ! mkdir -- "$directory" 2>/dev/null && [ ! -d "$directory" ]; then
      fail UPDATE_TOOLCHAIN_INVALID '无法创建本地运行环境目录（~/.local/share/zy-mail），请检查当前用户目录的写入权限。'
    fi
    if [ ! -O "$directory" ] || [ "$(CDPATH= cd -P -- "$directory" && pwd)" != "$directory" ]; then
      fail UPDATE_TOOLCHAIN_INVALID '本地运行环境目录（~/.local/share/zy-mail）未通过当前用户所有权或路径安全检查。'
    fi
  done

  work=$(mktemp -d "$root/.online-XXXXXXXX") || fail UPDATE_TOOLCHAIN_INVALID '无法在用户目录下创建安装临时目录，请检查磁盘空间与写入权限。'
  trap 'rm -rf -- "$work"' 0
  trap 'exit 1' HUP INT TERM
  cd -- "$work" || fail UPDATE_TOOLCHAIN_INVALID '无法访问安装临时目录，请检查目录权限。'

  # Restore the original bytes before provisioning or starting any executable.
  if ! base64 -d >"$work/bootstrap.gz" <<'ZYMAIL_BOOTSTRAP_PAYLOAD'
# @BOOTSTRAP_GZIP@
ZYMAIL_BOOTSTRAP_PAYLOAD
  then
    fail UPDATE_BOOTSTRAP_INTEGRITY '安装脚本内置引导模块校验未通过（文件可能下载不完整或被修改），请重新获取最新 Zy-Mail-install.sh。'
  fi
  bootstrap="$work/bootstrap-online.mjs"
  if ! env -i PATH="$PATH" gzip -dc "$work/bootstrap.gz" >"$bootstrap" 2>/dev/null ||
     [ "$(hash_file "$bootstrap")" != "$bootstrap_sha" ]; then
    fail UPDATE_BOOTSTRAP_INTEGRITY '安装脚本内置引导模块校验未通过（文件可能下载不完整或被修改），请重新获取最新 Zy-Mail-install.sh。'
  fi

  runtime="$root/node-$node_version"
  exec_node() {
    node_command=$1
    shift
    exec env -i HOME="$home" PATH="${node_command%/*}:$PATH" TMPDIR="$work" ZYMAIL_NO_CONFIG_WARNING=1 NODE_USE_ENV_PROXY=1 \
      ZYMAIL_ONLINE_POLICY_SHA256="$policy_sha" \
      ZYMAIL_ONLINE_LOCAL_ONLY="$local_recovery" \
      ${XDG_DATA_HOME+"XDG_DATA_HOME=$XDG_DATA_HOME"} ${XDG_CONFIG_HOME+"XDG_CONFIG_HOME=$XDG_CONFIG_HOME"} \
      ${XDG_CACHE_HOME+"XDG_CACHE_HOME=$XDG_CACHE_HOME"} \
      ${XDG_RUNTIME_DIR+"XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR"} ${ZYMAIL_HOME+"ZYMAIL_HOME=$ZYMAIL_HOME"} \
      ${LANG+"LANG=$LANG"} ${LC_ALL+"LC_ALL=$LC_ALL"} ${LC_CTYPE+"LC_CTYPE=$LC_CTYPE"} ${TZ+"TZ=$TZ"} \
      ${TERM+"TERM=$TERM"} ${NO_COLOR+"NO_COLOR=$NO_COLOR"} \
      ${USER+"USER=$USER"} ${LOGNAME+"LOGNAME=$LOGNAME"} ${SHELL+"SHELL=$SHELL"} \
      ${DBUS_SESSION_BUS_ADDRESS+"DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS"} ${DISPLAY+"DISPLAY=$DISPLAY"} \
      ${WAYLAND_DISPLAY+"WAYLAND_DISPLAY=$WAYLAND_DISPLAY"} ${XAUTHORITY+"XAUTHORITY=$XAUTHORITY"} \
      ${HTTPS_PROXY+"HTTPS_PROXY=$HTTPS_PROXY"} ${https_proxy+"https_proxy=$https_proxy"} \
      ${HTTP_PROXY+"HTTP_PROXY=$HTTP_PROXY"} ${http_proxy+"http_proxy=$http_proxy"} \
      ${ALL_PROXY+"ALL_PROXY=$ALL_PROXY"} ${all_proxy+"all_proxy=$all_proxy"} \
      ${NO_PROXY+"NO_PROXY=$NO_PROXY"} ${no_proxy+"no_proxy=$no_proxy"} \
      ${ZYMAIL_DEPENDENCY_REGISTRY+"ZYMAIL_DEPENDENCY_REGISTRY=$ZYMAIL_DEPENDENCY_REGISTRY"} \
      "$node_command" --no-warnings "$@"
  }
  node_env() (exec_node "$@")

  wait_for_probe() {
    probe_pid=$1
    limit=$2
    ticks=0
    while kill -0 "$probe_pid" 2>/dev/null && [ "$ticks" -lt "$limit" ]; do
      sleep 0.1
      ticks=$((ticks + 1))
    done
    if kill -0 "$probe_pid" 2>/dev/null; then kill -KILL "$probe_pid" 2>/dev/null || :; fi
    wait "$probe_pid" 2>/dev/null
  }

  find_local_node() {
    local_program="$sqlite_program; $(cat <<'ZYMAIL_LOCAL_NODE_PROBE'
const { accessSync, constants, realpathSync, statSync } = require('node:fs')
const { basename, dirname, join } = require('node:path')
const { spawnSync } = require('node:child_process')
const node = realpathSync(process.execPath)
if (basename(node) !== 'node' || /[:\u0000-\u001f\u007f]/.test(node)) process.exit(1)
const npm = join(dirname(node), 'npm')
if (!statSync(npm).isFile()) process.exit(1)
accessSync(npm, constants.X_OK)
const result = spawnSync(node, [npm, '--version'], {
  timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 4096, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
})
if (result.status !== 0 || !/^\d+\.\d+\.\d+/.test(result.stdout.trim())) process.exit(1)
process.stdout.write(process.version + '\n' + node + '\n')
ZYMAIL_LOCAL_NODE_PROBE
)"
    search_path="$caller_path:/opt/homebrew/bin:/usr/local/bin:/usr/bin:$home/.local/bin:$home/.volta/bin:"
    visited=:
    while [ -n "$search_path" ]; do
      directory=${search_path%%:*}
      search_path=${search_path#*:}
      case "$directory" in
        /*) ;;
        *) continue ;;
      esac
      candidate="$directory/node"
      if [ ! -f "$candidate" ] || [ ! -x "$candidate" ]; then continue; fi
      resolved_candidate=$(realpath "$candidate" 2>/dev/null) || continue
      case "$resolved_candidate" in "$root"/*) continue ;; esac
      case "$visited" in *":$resolved_candidate:"*) continue ;; esac
      visited="$visited$resolved_candidate:"
      (exec_node "$candidate" --input-type=commonjs -e "$local_program") >"$work/local-node" 2>/dev/null &
      if ! wait_for_probe "$!" 50; then continue; fi
      if ! { IFS= read -r local_version && IFS= read -r native_node; } <"$work/local-node"; then continue; fi
      case "$local_version" in v[0-9]*.[0-9]*.[0-9]*) ;; *) continue ;; esac
      case "$native_node" in "$root"/*) continue ;; /*/node) ;; *) continue ;; esac
      if [ -f "$native_node" ] && [ -x "$native_node" ]; then return 0; fi
    done
    return 1
  }

  verify_runtime() {
    candidate=$1
    native_node="$candidate/bin/node"
    npm_entry="$candidate/lib/node_modules/npm/bin/npm-cli.js"
    [ -O "$candidate" ] && [ "$(CDPATH= cd -P -- "$candidate" && pwd)" = "$candidate" ] &&
      [ -x "$native_node" ] && [ ! -L "$native_node" ] && [ ! -L "$candidate/bin" ] &&
      [ -x "$candidate/bin/npm" ] && [ "$(readlink "$candidate/bin/npm")" = ../lib/node_modules/npm/bin/npm-cli.js ] &&
      [ -f "$npm_entry" ] && [ ! -L "$npm_entry" ] &&
      [ "$(CDPATH= cd -P -- "${npm_entry%/*}" && pwd)" = "${npm_entry%/*}" ] &&
      [ "$(hash_file "$native_node")" = "$node_executable_sha" ] &&
      [ "$(hash_file "$npm_entry")" = "$npm_cli_sha" ] &&
      node_env "$native_node" --input-type=commonjs -e "$sqlite_program" "$node_version" >/dev/null 2>&1
  }

  mode=--interactive
  if [ "$json" -eq 1 ]; then mode=--json; fi
  banner
  progress_wait '正在检查本机运行环境（Node.js、npm 与 SQLite）…'
  if [ -n "$managed_node" ]; then
    (exec_node "$managed_node" --input-type=commonjs -e "$sqlite_program") >/dev/null 2>&1 &
    if wait_for_probe "$!" 200; then
      env -i HOME="$home" PATH="${managed_node%/*}:$PATH" TMPDIR="$work" \
        "$managed_npm" --version >"$work/npm-version" 2>/dev/null &
      if wait_for_probe "$!" 50 && IFS= read -r npm_version <"$work/npm-version"; then
        case "$npm_version" in
          [0-9]*.[0-9]*.[0-9]*)
            progress_done '已就绪：使用管理员指定的 Node.js 和 npm。'
            node_env "$managed_node" "$bootstrap" "$mode"
            exit $? ;;
        esac
      fi
    fi
    policy_result=UPDATE_TOOLCHAIN_INVALID
    has_retained_update || report_policy_failure "$policy_result"
    policy_sha=missing
    local_recovery=1
  fi
  if find_local_node; then
    progress_done "已就绪：复用本机 Node.js ${local_version}。"
    node_env "$native_node" "$bootstrap" "$mode"
    exit $?
  fi
  if [ "$local_recovery" -eq 1 ] && [ ! -d "$runtime" ]; then
    report_policy_failure "$policy_result"
  fi

  if [ ! -e "$runtime" ] && [ ! -L "$runtime" ]; then
    if [ "$local_recovery" -eq 1 ]; then report_policy_failure "$policy_result"; fi
    if [ "$tty_err" -eq 1 ]; then printf '\r\033[2K' >&2; fi
    progress "本机未检测到可用 Node.js，正在检查可用的下载镜像…"
    archive="$work/runtime.tar.gz"
    archive_name="node-$node_version-$platform-$arch"
    download_path="$node_version/$archive_name.tar.gz"
    probe_path="$node_version/SHASUMS256.txt"
    fallback_origin=${node_origin%/}
    node_ca_file=
    if [ -n "$node_ca" ]; then
      printf '%s' "$node_ca" | base64 -d >"$work/node-ca.pem" ||
        fail UPDATE_TOOLCHAIN_INVALID '无法读取下载源安全证书，请重新获取安装脚本后重试。'
      node_ca_file="$work/node-ca.pem"
    fi
    # A corporate network reaches the internet through a proxy that `env -i`
    # would otherwise drop, which would make every candidate look unreachable.
    # Each variable expands as one quoted-safe word: a bare string expansion
    # word-splits values like NO_PROXY="localhost, 127.0.0.1" and turns every
    # probe and download into a spurious "command not found".
    proxy_curl() {
      env -i PATH="$PATH" \
        ${HTTPS_PROXY+"HTTPS_PROXY=$HTTPS_PROXY"} ${https_proxy+"https_proxy=$https_proxy"} \
        ${HTTP_PROXY+"HTTP_PROXY=$HTTP_PROXY"} ${http_proxy+"http_proxy=$http_proxy"} \
        ${ALL_PROXY+"ALL_PROXY=$ALL_PROXY"} ${all_proxy+"all_proxy=$all_proxy"} \
        ${NO_PROXY+"NO_PROXY=$NO_PROXY"} ${no_proxy+"no_proxy=$no_proxy"} \
        curl "$@"
    }
    # Time to first byte ranks the public mirrors; an unreachable one drops out
    # instead of delaying the install. Every candidate serves the same bytes,
    # so the pinned archive hash still decides what is accepted.
    probe_mirror() (
      probe_origin=$1
      probe_output=$2
      probe_result=$(proxy_curl -q -sS -o /dev/null -L \
        --proto '=https' --proto-redir '=https' --connect-timeout 2 --max-time 4 \
        -w '%{time_starttransfer} %{http_code}' "$probe_origin/$probe_path" 2>/dev/null) || exit 1
      probe_latency=${probe_result%% *}
      probe_status=${probe_result##* }
      case "$probe_latency" in ''|*[!0-9.]*) exit 1 ;; esac
      case "$probe_status" in 200|206) ;; *) exit 1 ;; esac
      printf '%s %s\n' "$probe_latency" "$probe_origin" >"$probe_output"
    )
    mkdir -- "$work/mirrors" || fail UPDATE_TOOLCHAIN_INVALID '无法创建安装临时目录，请检查磁盘空间与写入权限。'
    probe_index=0
    for mirror in $node_public_mirrors; do
      probe_index=$((probe_index + 1))
      probe_mirror "$mirror" "$work/mirrors/$probe_index" &
    done
    wait
    node_sources=$(cat -- "$work/mirrors"/* 2>/dev/null | LC_ALL=C sort -n -s | cut -d' ' -f2 | tr '\n' ' ')
    # No mirror answered the probe: fall back to the official origin, then to the
    # channel's own toolchain origin.
    if [ -z "$node_sources" ]; then node_sources="https://nodejs.org/dist "; fi
    case " $node_sources " in
      *" $fallback_origin "*) ;;
      *) if [ -n "$fallback_origin" ]; then node_sources="$node_sources$fallback_origin "; fi ;;
    esac
    fetch_node_archive() (
      fetch_origin=$1
      set -- -q --fail --show-error --proto '=https' --proto-redir '=https' --connect-timeout 15 \
        --max-time 600 --max-filesize 100663296
      if [ "$json" -eq 1 ]; then set -- "$@" --silent; fi
      if [ -n "$node_ca_file" ] && [ "$fetch_origin" = "$fallback_origin" ]; then
        set -- "$@" --cacert "$node_ca_file"
      fi
      proxy_curl "$@" --output "$archive" "$fetch_origin/$download_path"
    )
    progress "正在下载 Node.js ${node_version}…（独立运行，不影响系统其他软件）"
    node_downloaded=0
    node_integrity_failed=0
    for node_source in $node_sources; do
      rm -f -- "$archive"
      if ! fetch_node_archive "$node_source"; then continue; fi
      if [ "$(hash_file "$archive")" = "$node_archive_sha" ]; then
        node_downloaded=1
        break
      fi
      node_integrity_failed=1
    done
    if [ "$node_downloaded" -ne 1 ]; then
      if [ "$node_integrity_failed" -eq 1 ]; then
        fail UPDATE_TOOLCHAIN_INTEGRITY '下载的 Node.js 安装包未通过完整性校验，请重新运行脚本重试。'
      fi
      fail UPDATE_TOOLCHAIN_DOWNLOAD_FAILED '无法下载受管 Node.js 安装包，请检查网络连接（公司网络请先设置 HTTPS_PROXY）后重新运行此脚本。'
    fi
    progress_wait '正在解压并自检 Node.js 运行环境…'
    if ! env -i PATH="$PATH" tar --no-same-owner -xzf "$archive" -C "$work" || ! verify_runtime "$work/$archive_name"; then
      fail UPDATE_TOOLCHAIN_INVALID '解压后的 Node.js 运行环境未通过自检，请重新运行脚本重试。'
    fi
    # rename refuses to replace a directory already populated by a parallel run.
    if ! node_env "$native_node" --input-type=commonjs -e 'require("node:fs").renameSync(process.argv[1],process.argv[2])' \
      "$work/$archive_name" "$runtime" >/dev/null 2>&1 && [ ! -d "$runtime" ]; then
      fail UPDATE_TOOLCHAIN_INVALID '无法保存 Node.js 运行环境到本地目录，请检查磁盘空间与权限。'
    fi
  fi
  if ! verify_runtime "$runtime"; then
    fail UPDATE_TOOLCHAIN_INVALID '本地 Node.js 运行环境未通过自检，可删除 ~/.local/share/zy-mail/toolchain 后重新运行脚本。'
  fi
  if [ -n "${archive:-}" ]; then
    progress_done "已就绪：独立 Node.js $node_version 运行环境准备完成。"
  else
    progress_done "已就绪：复用本地缓存的独立 Node.js $node_version 运行环境。"
  fi
  node_env "$runtime/bin/node" "$bootstrap" "$mode"
)
