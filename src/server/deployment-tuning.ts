export const adaptiveTuningScript = String.raw`
tuning_log() { printf 'Adaptive tuning: %s\n' "$1"; }

if resources=$(LC_ALL=C free -b) &&
   read -r ram swap < <(awk '/^Mem:/ { ram=$2 } /^Swap:/ { print ram, $2 }' <<< "$resources") &&
   [[ "$ram" =~ ^[1-9][0-9]*$ && "$swap" =~ ^[0-9]+$ ]]; then
  target=8388608
  if (( ram >= 2147483648 )); then target=16777216; fi
  if receive=$(sysctl -n net.core.rmem_max) && send=$(sysctl -n net.core.wmem_max); then
    if (( receive < target || send < target )); then
      if (( receive < target )); then receive=$target; fi
      if (( send < target )); then send=$target; fi
      if sysctl -q -w "net.core.rmem_max=$receive" "net.core.wmem_max=$send" &&
         printf 'net.core.rmem_max = %s\nnet.core.wmem_max = %s\n' "$receive" "$send" > /etc/sysctl.d/90-jetyet-udp.conf; then
        tuning_log "UDP buffer limits set to $receive receive / $send send bytes"
      else
        tuning_log 'UDP buffer limits could not be applied and persisted'
      fi
    else
      tuning_log "existing UDP buffer limits meet the target of $target bytes"
    fi
  else
    tuning_log 'UDP buffer limits are unavailable'
  fi

  swap_file=/var/lib/jetyet.swap
  swap_unit=$(systemd-escape --path --suffix=swap "$swap_file")
  unit_path="/etc/systemd/system/$swap_unit"
  if (( swap > 0 )) || findmnt --fstab --types swap --noheadings >/dev/null; then
    tuning_log 'existing swap preserved'
  elif (( ram >= 2147483648 )); then
    tuning_log 'swap skipped because RAM is at least 2 GiB'
  elif [[ -e "$swap_file" || -L "$swap_file" || -e "$unit_path" || -L "$unit_path" ]]; then
    tuning_log 'swap skipped because the managed path is already occupied'
  elif available=$(LC_ALL=C df -B1 --output=avail /var/lib | awk 'NR == 2 { print $1 }') &&
       [[ "$available" =~ ^[0-9]+$ ]] && (( available - ram >= 2147483648 )); then
    if swap_tmp=$(mktemp /var/lib/.jetyet-swap.XXXXXX); then
      if dd if=/dev/zero of="$swap_tmp" bs=1M iflag=count_bytes count="$ram" status=none &&
         mkswap "$swap_tmp" >/dev/null && mv -T "$swap_tmp" "$swap_file" &&
         printf '[Swap]\nWhat=%s\n[Install]\nWantedBy=swap.target\n' "$swap_file" > "$unit_path" &&
         systemctl daemon-reload && systemctl start "$swap_unit"; then
        if systemctl enable "$swap_unit"; then
          tuning_log "created and enabled $ram bytes of swap"
        else
          tuning_log 'swap is active but could not be enabled at boot'
        fi
      else
        rm -f "$swap_tmp" "$swap_file" "$unit_path"
        systemctl daemon-reload || true
        tuning_log 'swap skipped because the host could not activate a swap file'
      fi
    else
      tuning_log 'swap skipped because the host could not allocate a temporary file'
    fi
  else
    tuning_log 'swap skipped because less than 2 GiB would remain on disk'
  fi
else
  tuning_log 'skipped because RAM and swap could not be read'
fi
`;

export const adaptiveTcpTuningScript = String.raw`
tuning_log() { printf 'Adaptive tuning: %s\n' "$1"; }

if resources=$(LC_ALL=C free -b) &&
   read -r ram swap < <(awk '/^Mem:/ { ram=$2 } /^Swap:/ { print ram, $2 }' <<< "$resources") &&
   [[ "$ram" =~ ^[1-9][0-9]*$ && "$swap" =~ ^[0-9]+$ ]]; then
  # Tier TCP/socket buffers and queues by host RAM for high-BDP links without risking OOM.
  if (( ram >= 4294967296 )); then
    max_buf=67108864
    rmem_def=524288
    wmem_def=262144
    backlog=32768
  elif (( ram >= 1073741824 )); then
    max_buf=33554432
    rmem_def=262144
    wmem_def=131072
    backlog=16384
  else
    max_buf=16777216
    rmem_def=131072
    wmem_def=65536
    backlog=4096
  fi

  sysctl_lines=""
  apply_sysctl() {
    local key="$1" val="$2"
    if sysctl -q -w "$key=$val" 2>/dev/null; then
      sysctl_lines+="$key = $val"$'\n'
      return 0
    fi
    return 1
  }
  apply_sysctl_floor() {
    local key="$1" floor="$2" cur=""
    if cur=$(sysctl -n "$key" 2>/dev/null) && [[ "$cur" =~ ^[0-9]+$ ]]; then
      if (( cur < floor )); then
        apply_sysctl "$key" "$floor" || true
      else
        sysctl_lines+="$key = $cur"$'\n'
      fi
    fi
    return 0
  }

  # Load tcp_bbr module if built as a module before checking availability.
  modprobe tcp_bbr 2>/dev/null || true
  if avail_cc=$(sysctl -n net.ipv4.tcp_available_congestion_control 2>/dev/null) && grep -qw bbr <<< "$avail_cc"; then
    if apply_sysctl net.core.default_qdisc fq && apply_sysctl net.ipv4.tcp_congestion_control bbr; then
      mkdir -p /etc/modules-load.d
      printf 'tcp_bbr\n' > /etc/modules-load.d/90-jetyet-bbr.conf 2>/dev/null || true
      # Apply fq immediately on active default-route interfaces so BBR pacing works without reboot.
      if command -v tc >/dev/null 2>&1; then
        for dev in $({ ip -4 route show default 2>/dev/null; ip -6 route show default 2>/dev/null; } | awk '{for(i=1;i<=NF;i++) if($i=="dev") print $(i+1)}' | sort -u); do
          tc qdisc replace dev "$dev" root fq 2>/dev/null || true
        done
      fi
      tuning_log 'TCP BBR with live fq pacing enabled'
    else
      tuning_log 'TCP BBR could not be applied'
    fi
  else
    tuning_log 'TCP BBR is unavailable on this kernel'
  fi

  apply_sysctl_floor net.core.rmem_max "$max_buf"
  apply_sysctl_floor net.core.wmem_max "$max_buf"
  apply_sysctl_floor net.core.rmem_default 262144
  apply_sysctl_floor net.core.wmem_default 262144
  apply_sysctl_floor net.core.optmem_max 65536
  apply_sysctl_floor net.core.somaxconn "$backlog"
  apply_sysctl_floor net.core.netdev_max_backlog "$backlog"
  apply_sysctl_floor net.ipv4.tcp_max_syn_backlog "$backlog"

  if apply_sysctl net.ipv4.tcp_rmem "4096 $rmem_def $max_buf" &&
     apply_sysctl net.ipv4.tcp_wmem "4096 $wmem_def $max_buf"; then
    tuning_log "High-BDP TCP buffers set to $max_buf bytes max (backlog $backlog)"
  else
    tuning_log 'TCP buffer limits could not be applied'
  fi

  # Latency, burst retention, anti-bufferbloat, and high-concurrency stability knobs.
  apply_sysctl net.ipv4.tcp_window_scaling 1 || true
  apply_sysctl net.ipv4.tcp_moderate_rcvbuf 1 || true
  apply_sysctl net.ipv4.tcp_slow_start_after_idle 0 || true
  apply_sysctl net.ipv4.tcp_mtu_probing 1 || true
  apply_sysctl net.ipv4.tcp_fastopen 3 || true
  apply_sysctl net.ipv4.tcp_notsent_lowat 16384 || true
  apply_sysctl net.ipv4.tcp_tw_reuse 1 || true
  apply_sysctl net.ipv4.ip_local_port_range "10240 65535" || true
  apply_sysctl net.ipv4.tcp_fin_timeout 15 || true
  apply_sysctl net.ipv4.tcp_keepalive_time 300 || true
  apply_sysctl net.ipv4.tcp_keepalive_intvl 30 || true
  apply_sysctl net.ipv4.tcp_keepalive_probes 5 || true

  if [[ -n "$sysctl_lines" ]]; then
    printf '%s' "$sysctl_lines" > /etc/sysctl.d/95-jetyet-tcp.conf || tuning_log 'TCP sysctl config could not be persisted'
  fi

  swap_file=/var/lib/jetyet.swap
  swap_unit=$(systemd-escape --path --suffix=swap "$swap_file")
  unit_path="/etc/systemd/system/$swap_unit"
  if (( swap > 0 )) || findmnt --fstab --types swap --noheadings >/dev/null; then
    tuning_log 'existing swap preserved'
  elif (( ram >= 2147483648 )); then
    tuning_log 'swap skipped because RAM is at least 2 GiB'
  elif [[ -e "$swap_file" || -L "$swap_file" || -e "$unit_path" || -L "$unit_path" ]]; then
    tuning_log 'swap skipped because the managed path is already occupied'
  elif available=$(LC_ALL=C df -B1 --output=avail /var/lib | awk 'NR == 2 { print $1 }') &&
       [[ "$available" =~ ^[0-9]+$ ]] && (( available - ram >= 2147483648 )); then
    if swap_tmp=$(mktemp /var/lib/.jetyet-swap.XXXXXX); then
      if dd if=/dev/zero of="$swap_tmp" bs=1M iflag=count_bytes count="$ram" status=none &&
         mkswap "$swap_tmp" >/dev/null && mv -T "$swap_tmp" "$swap_file" &&
         printf '[Swap]\nWhat=%s\n[Install]\nWantedBy=swap.target\n' "$swap_file" > "$unit_path" &&
         systemctl daemon-reload && systemctl start "$swap_unit"; then
        if systemctl enable "$swap_unit"; then
          tuning_log "created and enabled $ram bytes of swap"
        else
          tuning_log 'swap is active but could not be enabled at boot'
        fi
      else
        rm -f "$swap_tmp" "$swap_file" "$unit_path"
        systemctl daemon-reload || true
        tuning_log 'swap skipped because the host could not activate a swap file'
      fi
    else
      tuning_log 'swap skipped because the host could not allocate a temporary file'
    fi
  else
    tuning_log 'swap skipped because less than 2 GiB would remain on disk'
  fi
else
  tuning_log 'skipped because RAM and swap could not be read'
fi
`;

export const xanmodKernelTuningScript = String.raw`
tuning_log() { printf 'Adaptive tuning: %s\n' "$1"; }

kernel_reboot_required=0
if uname -r | grep -qi xanmod; then
  tuning_log "XanMod kernel already active ($(uname -r))"
elif [[ "$(uname -m)" != "x86_64" ]]; then
  tuning_log "XanMod kernel skipped (x86_64 required; host is $(uname -m))"
elif command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet; then
  tuning_log "XanMod kernel skipped (container virtualization cannot replace kernel)"
elif python3 -c "import glob,sys; p=glob.glob('/sys/firmware/efi/efivars/SecureBoot-*'); sys.exit(0 if p and open(p[0],'rb').read()[-1:]==b'\x01' else 1)" 2>/dev/null; then
  tuning_log "XanMod kernel skipped (UEFI Secure Boot is enabled)"
else
  xanmod_abi=$(python3 - <<'PY'
flags = set()
with open('/proc/cpuinfo') as f:
    for line in f:
        if line.startswith('flags'):
            flags.update(line.split(':', 1)[1].split())
            break
v2 = {'cx16', 'lahf_lm', 'popcnt', 'sse4_1', 'sse4_2', 'ssse3'}
v3 = v2 | {'avx', 'avx2', 'bmi1', 'bmi2', 'f16c', 'fma', 'movbe', 'xsave'}
v4 = v3 | {'avx512f', 'avx512bw', 'avx512cd', 'avx512dq', 'avx512vl'}
if v4 <= flags:
    print('x64v4')
elif v3 <= flags:
    print('x64v3')
elif v2 <= flags:
    print('x64v2')
PY
)
  if [[ -z "$xanmod_abi" ]]; then
    tuning_log "XanMod kernel skipped (CPU does not meet x86-64-v2 requirement)"
  elif ! command -v apt-get >/dev/null 2>&1; then
    tuning_log "XanMod kernel skipped (apt-get unavailable)"
  else
    xanmod_pkg="linux-xanmod-lts-$xanmod_abi"
    xanmod_codename=$(awk -F= '/^VERSION_CODENAME=/{gsub(/"/,"",$2); print $2; exit}' /etc/os-release 2>/dev/null || true)
    if [[ -z "$xanmod_codename" ]] && command -v lsb_release >/dev/null 2>&1; then
      xanmod_codename=$(lsb_release -sc 2>/dev/null || true)
    fi
    if [[ -z "$xanmod_codename" ]]; then
      tuning_log "XanMod kernel skipped (unable to determine OS codename)"
    elif dpkg -s "$xanmod_pkg" 2>/dev/null | grep -q '^Status: install ok installed$'; then
      tuning_log "$xanmod_pkg is already installed but running kernel is $(uname -r); check GRUB default boot entry"
    else
      xanmod_err_file=$(mktemp /tmp/jetyet-xanmod-err.XXXXXX)
      if (
        (command -v gpg >/dev/null 2>&1 && test -e /etc/ssl/certs/ca-certificates.crt || (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq gpg ca-certificates)) &&
        mkdir -p /etc/apt/keyrings /etc/apt/sources.list.d &&
        chmod 755 /etc/apt/keyrings /etc/apt/sources.list.d &&
        curl -fLsS --retry 2 --max-time 60 https://dl.xanmod.org/archive.key | gpg --dearmor --yes -o /etc/apt/keyrings/xanmod-archive-keyring.gpg &&
        chmod 644 /etc/apt/keyrings/xanmod-archive-keyring.gpg &&
        printf 'deb [signed-by=/etc/apt/keyrings/xanmod-archive-keyring.gpg] https://deb.xanmod.org %s main\n' "$xanmod_codename" > /etc/apt/sources.list.d/xanmod-release.list &&
        chmod 644 /etc/apt/sources.list.d/xanmod-release.list &&
        apt-get update -qq &&
        DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$xanmod_pkg"
      ) 2>"$xanmod_err_file"; then
        rm -f "$xanmod_err_file"
        # Persist the full high-BDP + BBRv3/fq profile for the new XanMod kernel on boot,
        # even if the current stock kernel lacked BBR or newer TCP sysctl knobs.
        if x_ram=$(LC_ALL=C free -b | awk '/^Mem:/ { print $2 }') && [[ "$x_ram" =~ ^[1-9][0-9]*$ ]]; then
          if (( x_ram >= 4294967296 )); then
            x_max=67108864; x_rdef=524288; x_wdef=262144; x_bl=32768
          elif (( x_ram >= 1073741824 )); then
            x_max=33554432; x_rdef=262144; x_wdef=131072; x_bl=16384
          else
            x_max=16777216; x_rdef=131072; x_wdef=65536; x_bl=4096
          fi
          boot_sysctl_floor() {
            local key="$1" value="$2" current
            if current=$(sysctl -n "$key" 2>/dev/null) &&
               [[ "$current" =~ ^[0-9]+$ ]] && (( current > value )); then
              value=$current
            fi
            printf '%s = %s\n' "$key" "$value"
          }
          mkdir -p /etc/modules-load.d /etc/sysctl.d
          printf 'tcp_bbr\n' > /etc/modules-load.d/90-jetyet-bbr.conf 2>/dev/null || true
          cat > /etc/sysctl.d/95-jetyet-tcp.conf <<EOF
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
$(boot_sysctl_floor net.core.rmem_max "$x_max")
$(boot_sysctl_floor net.core.wmem_max "$x_max")
$(boot_sysctl_floor net.core.rmem_default 262144)
$(boot_sysctl_floor net.core.wmem_default 262144)
$(boot_sysctl_floor net.core.optmem_max 65536)
$(boot_sysctl_floor net.core.somaxconn "$x_bl")
$(boot_sysctl_floor net.core.netdev_max_backlog "$x_bl")
$(boot_sysctl_floor net.ipv4.tcp_max_syn_backlog "$x_bl")
net.ipv4.tcp_rmem = 4096 $x_rdef $x_max
net.ipv4.tcp_wmem = 4096 $x_wdef $x_max
net.ipv4.tcp_window_scaling = 1
net.ipv4.tcp_moderate_rcvbuf = 1
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_fastopen = 3
net.ipv4.tcp_notsent_lowat = 16384
net.ipv4.tcp_tw_reuse = 1
net.ipv4.ip_local_port_range = 10240 65535
net.ipv4.tcp_fin_timeout = 15
net.ipv4.tcp_keepalive_time = 300
net.ipv4.tcp_keepalive_intvl = 30
net.ipv4.tcp_keepalive_probes = 5
EOF
        fi
        kernel_reboot_required=1
        tuning_log "installed $xanmod_pkg (BBRv3); full boot sysctl profile persisted and VPS reboot scheduled"
        echo 'KERNEL_REBOOT_REQUIRED=1'
      else
        xanmod_err=$(tail -n 3 "$xanmod_err_file" 2>/dev/null | tr '\n' ' ' | sed 's/[[:space:]]\+/ /g')
        if [[ -z "$xanmod_err" ]]; then xanmod_err="unknown error"; fi
        rm -f "$xanmod_err_file" /etc/apt/sources.list.d/xanmod-release.list
        tuning_log "XanMod kernel installation failed ($xanmod_codename/$xanmod_pkg: $xanmod_err); continuing with stock kernel"
      fi
    fi
  fi
fi
`;
