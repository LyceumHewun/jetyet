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
    printf '%s' "$sysctl_lines" > /etc/sysctl.d/90-jetyet-tcp.conf || tuning_log 'TCP sysctl config could not be persisted'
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
