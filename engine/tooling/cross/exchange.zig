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

pub fn main(init: std.process.Init.Minimal) u8 {
    var it = init.args.iterate();
    _ = it.next();
    const a = it.next() orelse return 2;
    const b = it.next() orelse return 2;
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
