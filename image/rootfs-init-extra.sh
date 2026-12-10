# shellcheck shell=sh
# Appended by gondolin build to the rootfs /init, just before it execs sandboxd.
# sandboxd waits only for the processes it starts, so as PID 1 it leaves every
# orphan a zombie until the process table fills (#15). tini as PID 1 reaps them
# and runs sandboxd as its child; without tini, init goes on to exec sandboxd.
if [ -x /sbin/tini ]; then
  exec /sbin/tini -- /usr/bin/sandboxd
fi
