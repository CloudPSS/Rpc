namespace * common

enum Mode { FAST = 1, SLOW = 2 }
typedef i64 Counter
const Counter MINIMUM = -9223372036854775808
const map<string, list<i64>> LIMITS = {"max": [9223372036854775807]}

struct Ref {
  1: required list<string> path
  2: string hash
}
exception ObjectNotFound { 1: string hash }
service Base { string ping() }

struct Limits {
  1: i64 size
  2: bool enabled
  3: list<Counter> offsets
}
