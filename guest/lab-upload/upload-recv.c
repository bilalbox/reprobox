/*
 * Framed file receiver on a serial port (ttyS3).
 *
 * Host → guest (binary):
 *   magic "UPLD" | ver u8=1 | flags u8=0 | path_len u16BE | path UTF-8
 *   | data_len u32BE | data | crc32 u32BE (IEEE of data)
 *
 * Guest → host (ASCII lines):
 *   PROG <bytes_received>
 *   OK <path> <size>
 *   ERR <message>
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <termios.h>
#include <unistd.h>

#define MAX_PATH 4096
#define MAX_DATA (16u * 1024u * 1024u)
#define PROG_EVERY (64u * 1024u)

static uint32_t crc32_table[256];
static int crc32_ready = 0;

static void crc32_init(void) {
  for (uint32_t i = 0; i < 256; i++) {
    uint32_t c = i;
    for (int j = 0; j < 8; j++) {
      c = (c & 1u) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
    }
    crc32_table[i] = c;
  }
  crc32_ready = 1;
}

/* Running CRC: start at 0xFFFFFFFF, finish with ~crc. */
static uint32_t crc32_update(uint32_t crc, const uint8_t *buf, size_t len) {
  if (!crc32_ready) crc32_init();
  for (size_t i = 0; i < len; i++) {
    crc = crc32_table[(crc ^ buf[i]) & 0xffu] ^ (crc >> 8);
  }
  return crc;
}

static int read_exact(int fd, void *buf, size_t n) {
  uint8_t *p = buf;
  size_t got = 0;
  while (got < n) {
    ssize_t r = read(fd, p + got, n - got);
    if (r < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (r == 0) return -1;
    got += (size_t)r;
  }
  return 0;
}

static int write_all(int fd, const void *buf, size_t n) {
  const uint8_t *p = buf;
  size_t sent = 0;
  while (sent < n) {
    ssize_t w = write(fd, p + sent, n - sent);
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    sent += (size_t)w;
  }
  return 0;
}

static void emit(int fd, const char *msg) {
  write_all(fd, msg, strlen(msg));
}

static void emitf(int fd, const char *fmt, ...) {
  char buf[512];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  if (n > 0) {
    size_t len = (size_t)n < sizeof(buf) ? (size_t)n : sizeof(buf) - 1;
    write_all(fd, buf, len);
  }
}

static int mkdir_p_parent(const char *path) {
  char tmp[MAX_PATH];
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof(tmp)) return -1;
  memcpy(tmp, path, len + 1);

  char *slash = strrchr(tmp, '/');
  if (!slash || slash == tmp) return 0;
  *slash = '\0';

  for (char *p = tmp + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      if (mkdir(tmp, 0755) < 0 && errno != EEXIST) return -1;
      *p = '/';
    }
  }
  if (mkdir(tmp, 0755) < 0 && errno != EEXIST) return -1;
  return 0;
}

static int configure_tty(int fd) {
  struct termios tio;
  if (tcgetattr(fd, &tio) < 0) return -1;
  cfmakeraw(&tio);
  tio.c_cc[VMIN] = 1;
  tio.c_cc[VTIME] = 0;
  if (tcsetattr(fd, TCSANOW, &tio) < 0) return -1;
  return 0;
}

/* Read and discard n bytes so the next frame starts aligned. */
static int drain(int fd, uint64_t n) {
  uint8_t buf[4096];
  while (n > 0) {
    size_t want = n < sizeof(buf) ? (size_t)n : sizeof(buf);
    if (read_exact(fd, buf, want) < 0) return -1;
    n -= want;
  }
  return 0;
}

/* Consume the rest of a rejected frame, then send its single final line. */
static int reject(int fd, uint64_t remaining, const char *msg) {
  if (drain(fd, remaining) < 0) return -1;
  emit(fd, msg);
  return 0;
}

static int reject_errno(int fd, uint64_t remaining, const char *stage, int err) {
  char msg[256];
  snprintf(msg, sizeof(msg), "ERR %s: %s\n", stage, strerror(err));
  return reject(fd, remaining, msg);
}

/*
 * Replacement policy: the payload is staged in a private sibling file
 * (mkstemp, 0600) and renamed over the destination only after the CRC
 * matches, so a failed transfer never touches the previous file.
 * Existing regular files keep their permission bits (0777 mask); new files
 * get 0644. Symlinks and special files are rejected, not followed.
 */
static int handle_one(int fd) {
  uint8_t hdr[8];
  if (read_exact(fd, hdr, 8) < 0) return -1;

  if (hdr[0] != 'U' || hdr[1] != 'P' || hdr[2] != 'L' || hdr[3] != 'D') {
    emit(fd, "ERR bad magic\n");
    return 0;
  }
  if (hdr[4] != 1) {
    emit(fd, "ERR unsupported version\n");
    return 0;
  }

  uint16_t path_len = ((uint16_t)hdr[6] << 8) | hdr[7];
  if (path_len == 0 || path_len >= MAX_PATH) {
    emit(fd, "ERR bad path_len\n");
    return 0;
  }

  char path[MAX_PATH];
  if (read_exact(fd, path, path_len) < 0) return -1;
  path[path_len] = '\0';

  uint8_t lenbuf[4];
  if (read_exact(fd, lenbuf, 4) < 0) return -1;
  uint32_t data_len =
      ((uint32_t)lenbuf[0] << 24) | ((uint32_t)lenbuf[1] << 16) |
      ((uint32_t)lenbuf[2] << 8) | (uint32_t)lenbuf[3];
  if (data_len > MAX_DATA) {
    emit(fd, "ERR file too large\n");
    return 0;
  }
  /* Bytes still owed by the host for this frame: payload plus CRC. */
  const uint64_t body = (uint64_t)data_len + 4u;

  if (path[0] != '/') return reject(fd, body, "ERR path must be absolute\n");
  if (strstr(path, "..") != NULL) return reject(fd, body, "ERR path rejects ..\n");

  if (mkdir_p_parent(path) < 0) return reject_errno(fd, body, "mkdir", errno);

  mode_t mode = 0644;
  struct stat st;
  if (lstat(path, &st) == 0) {
    if (S_ISLNK(st.st_mode)) return reject(fd, body, "ERR destination is a symlink\n");
    if (!S_ISREG(st.st_mode)) return reject(fd, body, "ERR destination is not a regular file\n");
    mode = st.st_mode & 0777;
  } else if (errno != ENOENT) {
    return reject_errno(fd, body, "stat", errno);
  }

  /* Sibling staging file in the destination directory, so rename is atomic. */
  char tmp[MAX_PATH + 16];
  const char *slash = strrchr(path, '/');
  int dir_len = (int)(slash - path);
  int n = snprintf(tmp, sizeof(tmp), "%.*s/.upld-XXXXXX", dir_len, path);
  if (n < 0 || (size_t)n >= sizeof(tmp)) return reject(fd, body, "ERR path too long\n");
  int out = mkstemp(tmp);
  if (out < 0) return reject_errno(fd, body, "open", errno);

  uint32_t crc = 0xFFFFFFFFu;
  uint32_t received = 0;
  uint32_t next_prog = PROG_EVERY;
  uint8_t chunk[4096];
  int write_err = 0;

  while (received < data_len) {
    uint32_t remain = data_len - received;
    size_t want = remain < sizeof(chunk) ? remain : sizeof(chunk);
    if (read_exact(fd, chunk, want) < 0) {
      close(out);
      unlink(tmp);
      return -1;
    }
    /* After a disk error keep consuming the body so the stream stays aligned. */
    if (!write_err && write_all(out, chunk, want) < 0) write_err = errno;
    crc = crc32_update(crc, chunk, want);
    received += (uint32_t)want;
    if (received >= next_prog || received == data_len) {
      emitf(fd, "PROG %u\n", received);
      next_prog = received + PROG_EVERY;
    }
  }
  crc = ~crc;

  uint8_t crcbuf[4];
  if (read_exact(fd, crcbuf, 4) < 0) {
    close(out);
    unlink(tmp);
    return -1;
  }
  uint32_t expect =
      ((uint32_t)crcbuf[0] << 24) | ((uint32_t)crcbuf[1] << 16) |
      ((uint32_t)crcbuf[2] << 8) | (uint32_t)crcbuf[3];

  const char *stage = NULL;
  int err = 0;
  if (write_err) {
    stage = "write";
    err = write_err;
  } else if (expect != crc) {
    stage = "crc";
  } else if (fchmod(out, mode) < 0) {
    stage = "chmod";
    err = errno;
  } else if (fsync(out) < 0) {
    stage = "sync";
    err = errno;
  }
  if (close(out) < 0 && !stage) {
    stage = "close";
    err = errno;
  }
  if (!stage && rename(tmp, path) < 0) {
    stage = "rename";
    err = errno;
  }

  if (stage) {
    unlink(tmp);
    if (strcmp(stage, "crc") == 0) {
      emit(fd, "ERR crc mismatch\n");
    } else {
      emitf(fd, "ERR %s: %s\n", stage, strerror(err));
    }
    return 0;
  }

  emitf(fd, "OK %s %u\n", path, data_len);
  return 0;
}

int main(int argc, char **argv) {
  const char *dev = argc > 1 ? argv[1] : "/dev/ttyS3";
  crc32_init();

  for (;;) {
    int fd = open(dev, O_RDWR | O_NOCTTY);
    if (fd < 0) {
      sleep(1);
      continue;
    }
    configure_tty(fd);
    while (handle_one(fd) == 0) {
      /* keep receiving */
    }
    close(fd);
    sleep(1);
  }
  return 0;
}
