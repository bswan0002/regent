// rtime: run argv, then write one JSON line to fd 3 with the monotonic wall time from fork to
// reap, and the CPU time and peak RSS of the command and every descendant it reaped
// (getrusage(RUSAGE_CHILDREN) before and after). A process that outlives the command or is
// reaped by someone else (the Rex server, the Regent Daemon) is not counted: that is the point,
// this measures launcher work only. With leading `--log FILE --label LABEL`, the line (with the
// label) is appended to FILE instead, for commands the Daemon or the TUI launches, whose own
// rusage would otherwise land in a process the benchmark cannot see. Build: cc -O2 -o rtime rtime.c
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static long long us(struct timeval t) { return (long long)t.tv_sec * 1000000LL + t.tv_usec; }

int main(int argc, char **argv) {
  const char *log = NULL, *label = "";
  while (argc > 2 && argv[1][0] == '-' && argv[1][1] == '-') {
    if (strcmp(argv[1], "--log") == 0) log = argv[2];
    else if (strcmp(argv[1], "--label") == 0) label = argv[2];
    else break;
    argv += 2; argc -= 2;
  }
  if (argc < 2) { fprintf(stderr, "usage: rtime [--log FILE --label LABEL] COMMAND...\n"); return 64; }
  int out = 3;
  if (log) out = open(log, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0644);
  else fcntl(3, F_SETFD, FD_CLOEXEC);
  struct rusage before, after;
  getrusage(RUSAGE_CHILDREN, &before);
  struct timespec t0, t1;
  clock_gettime(CLOCK_MONOTONIC, &t0);
  pid_t pid = fork();
  if (pid < 0) { perror("fork"); return 70; }
  if (pid == 0) { execvp(argv[1], argv + 1); perror("exec"); _exit(127); }
  int status = 0;
  while (waitpid(pid, &status, 0) < 0) {}
  clock_gettime(CLOCK_MONOTONIC, &t1);
  getrusage(RUSAGE_CHILDREN, &after);
  long long wall_us = (t1.tv_sec - t0.tv_sec) * 1000000LL + (t1.tv_nsec - t0.tv_nsec) / 1000;
  int code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
  dprintf(out, "{\"label\":\"%s\",\"wall_us\":%lld,\"user_us\":%lld,\"sys_us\":%lld,\"maxrss_bytes\":%ld,\"code\":%d}\n",
          label, wall_us, us(after.ru_utime) - us(before.ru_utime),
          us(after.ru_stime) - us(before.ru_stime), after.ru_maxrss, code);
  return code;
}
