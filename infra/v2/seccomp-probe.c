// The build probes filter installation directly; the refusal test denies it to the real executor.
#include <errno.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
    perror("seccomp-probe: PR_SET_NO_NEW_PRIVS");
    return 1;
  }
  struct sock_filter allow[] = { BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW) };
  struct sock_filter deny[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_seccomp, 3, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_prctl, 0, 3),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PR_SET_SECCOMP, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EINVAL),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  int denying = argc > 2 && strcmp(argv[1], "--deny-seccomp") == 0;
  struct sock_fprog program = denying
    ? (struct sock_fprog){ sizeof(deny) / sizeof(deny[0]), deny }
    : (struct sock_fprog){ sizeof(allow) / sizeof(allow[0]), allow };
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) != 0) {
    int error = errno;
    fprintf(stderr, "seccomp-probe: PR_SET_SECCOMP(%s)=-1 errno=%d (%s)\n",
            denying ? "deny-install" : "allow-all", error, strerror(error));
    return 77;
  }
  if (denying) {
    execvp(argv[2], &argv[2]);
    perror("seccomp-probe: exec");
    return 1;
  }
  puts("seccomp-probe: PR_SET_SECCOMP(allow-all)=0");
  return 0;
}
