include "common.thrift"
typedef binary Bytes
const common.Limits BOUNDS = {"size": 9223372036854775807, "enabled": true, "offsets": [0, -5]}
struct Chain { 1: Chain next }
struct Node { 1: Link link }
struct Link { 1: optional Node target = {} }
struct Envelope { 1: Link link }
struct Branch { 1: Children children }
struct Children { 1: optional map<string, list<Branch>> groups = {"root": [{}]} }
struct Options { 1: common.Mode mode, 2: common.Mode configured = common.Mode.FAST }
exception Fault { 1: required string stack }
service Diagnostics { void run(1: common.Mode mode) throws (1: Fault fault) }
exception LogError { 1: optional string message }
exception NamedError { 1: optional string name, 2: optional string stack }
exception SpecialError { 1: optional string constructor, 2: optional string toString }
exception Failure { 1: optional string reason, 2: common.Ref ref }
struct Defaults { 1: map<i32, string> items = {} }
struct Record { 1: map<string,string> data }
exception Error { 1: required string message }
service Parameters { void sink(1: string output, 2: string rpc) }
service Names { void constructor(1: binary args) }
struct Job { 1: required string id }
struct JobInput { 1: string name }
const string readJob = "constant"
const string writeJob = "constant"
const string createJobInput = "constant"
struct Jobs { 1: JobInput input, 2: list<Job> jobs }
struct Buffer { 1: binary raw }
struct Map { 1: map<i32, string> values }
struct Array { 1: list<Job> jobs }
struct Partial { 1: map<string, set<binary>> data }
struct Ticket { 1: required string toString, 2: optional string __proto__, 3: optional string constructor }
union One { 1: string first = "x", 2: string second }
struct RawData {
  1: required Bytes value__ubjson
  2: list<common.Ref> refs
}
struct GCOptions {
  1: optional double maxTtl = 180
  2: optional i64 count = 9223372036854775807
  3: optional bool dryRun = true
  4: optional common.Mode mode = common.Mode.SLOW
  5: optional list<string> tags = ["test"]
}
union Value {
  1: string text
  2: binary bytes
}
struct Tree {
  1: optional map<string, list<Tree>> children
  2: optional set<i32> ids
  3: optional map<i64, Value> index
  4: optional uuid key
}
service ObjectService extends common.Base {
  string put(1: RawData value) throws (1: common.ObjectNotFound error)
  map<string, RawData> get(1: list<string> keys)
  string stats()
  Tree echo(1: Tree tree)
  common.Counter count(1: GCOptions options)
}
