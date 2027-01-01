const std = @import("std");
const linux = std.os.linux;

comptime {
    if (@import("builtin").zig_version.order(.{ .major = 0, .minor = 16, .patch = 0 }) != .eq)
        @compileError("install Zig 0.16.0 to build the exchange helper");
    if (@as(u32, @bitCast(linux.RENAME{ .EXCHANGE = true })) != (1 << 1))
        @compileError("RENAME_EXCHANGE bit mismatch");
}

fn validPath(p: []const u8) bool {
    if (p.len < 2 or p[0] != '/') return false;
    var it = std.mem.splitScalar(u8, p[1..], '/');
    while (it.next()) |seg| {
        if (seg.len == 0 or std.mem.eql(u8, seg, ".") or std.mem.eql(u8, seg, "..")) return false;
    }
    return true;
}

fn isAncestor(a: []const u8, b: []const u8) bool {
    return b.len > a.len and std.mem.startsWith(u8, b, a) and b[a.len] == '/';
}

fn writeStderr(msg: []const u8) void {
    var off: usize = 0;
    while (off < msg.len) {
        const rc = linux.write(2, msg.ptr + off, msg.len - off);
        if (linux.errno(rc) != .SUCCESS or rc == 0) return;
        off += rc;
    }
}

fn lockName(name: []const u8) bool {
    if (std.mem.eql(u8, name, ".sweep.lock")) return true;
    if (name.len != 8 or !std.mem.startsWith(u8, name, "lock-")) return false;
    for (name[5..]) |c| if (!std.ascii.isDigit(c) and (c < 'a' or c > 'f')) return false;
    return true;
}

fn regular(dir: i32, name: [*:0]const u8, flags: u32) ?linux.Statx {
    var st: linux.Statx = undefined;
    const wanted: linux.STATX = .{ .TYPE = true, .NLINK = true, .UID = true, .SIZE = true, .INO = true };
    if (linux.errno(linux.statx(dir, name, flags, wanted, &st)) != .SUCCESS) return null;
    const mask: u32 = @bitCast(wanted);
    if (@as(u32, @bitCast(st.mask)) & mask != mask or !linux.S.ISREG(st.mode) or st.uid != linux.geteuid() or st.nlink != 1 or st.size != 0) return null;
    return st;
}

fn probe(dir: i32, name: [:0]const u8) u8 {
    if (!lockName(name)) return 2;
    const before = regular(dir, name.ptr, linux.AT.SYMLINK_NOFOLLOW) orelse return 1;
    const opened = linux.openat(dir, name.ptr, .{ .NOFOLLOW = true, .NONBLOCK = true }, 0);
    if (linux.errno(opened) != .SUCCESS) return 1;
    const fd: i32 = @intCast(opened);
    defer _ = linux.close(fd);
    const held = regular(fd, "", linux.AT.EMPTY_PATH) orelse return 1;
    if (before.ino != held.ino or before.dev_major != held.dev_major or before.dev_minor != held.dev_minor) return 1;
    return switch (linux.errno(linux.flock(fd, 2 | 4))) { // LOCK_EX | LOCK_NB
        .SUCCESS => 0,
        .AGAIN => 4,
        else => 1,
    };
}

pub fn main(init: std.process.Init.Minimal) u8 {
    var it = init.args.iterate();
    _ = it.next();
    const a = it.next() orelse return 2;
    const b = it.next() orelse return 2;
    if (std.mem.eql(u8, a, "--scan") and validPath(b)) {
        const opened = linux.openat(linux.AT.FDCWD, b.ptr, .{ .DIRECTORY = true, .NOFOLLOW = true }, 0);
        if (linux.errno(opened) != .SUCCESS) return 1;
        const dir: i32 = @intCast(opened);
        defer _ = linux.close(dir);
        while (it.next()) |name| {
            const status = probe(dir, name);
            if (status != 0) {
                if (status != 2) writeStderr(name);
                return status;
            }
        }
        return 0;
    }
    if (it.next() != null) return 2;
    if (!validPath(a) or !validPath(b) or std.mem.eql(u8, a, b) or isAncestor(a, b) or isAncestor(b, a))
        return 2;

    const rc = linux.renameat2(linux.AT.FDCWD, a.ptr, linux.AT.FDCWD, b.ptr, .{ .EXCHANGE = true });
    const err = linux.errno(rc);
    if (err == .SUCCESS) return 0;

    var buf: [64]u8 = undefined;
    const tag = std.enums.tagName(linux.E, err);
    const line = if (tag) |name|
        std.fmt.bufPrint(&buf, "errno={d} (E{s})\n", .{ @intFromEnum(err), name }) catch "errno=unknown\n"
    else
        std.fmt.bufPrint(&buf, "errno={d} (UNKNOWN)\n", .{@intFromEnum(err)}) catch "errno=unknown\n";
    writeStderr(line);
    return switch (err) {
        .NOSYS, .INVAL, .OPNOTSUPP => 3,
        else => 1,
    };
}
