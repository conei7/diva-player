# shellcheck shell=dash
# Functions of scripts/harden-sbc-stateful-services.sh. That script sources this file in place; run the script, not this file.
validate_trivy_db_metadata() {
    local metadata_path="$1" evidence_path="$2"
    [ -f "$metadata_path" ] && [ ! -L "$metadata_path" ] || return 1
    "$PYTHON_COMMAND" -I -B - "$metadata_path" "$evidence_path" <<'PY'
import datetime as dt
import json
import os
import stat
import sys

source, destination = sys.argv[1:]
info = os.lstat(source)
if not stat.S_ISREG(info.st_mode) or info.st_size <= 0 or info.st_size > 1024 * 1024:
    raise SystemExit(2)
with open(source, "rb") as handle:
    raw = handle.read()
document = json.loads(raw)
updated_raw = document.get("UpdatedAt")
if not isinstance(updated_raw, str):
    raise SystemExit(3)
updated = dt.datetime.fromisoformat(updated_raw.replace("Z", "+00:00"))
if updated.tzinfo is None:
    raise SystemExit(4)
now = dt.datetime.now(dt.timezone.utc)
age = (now - updated.astimezone(dt.timezone.utc)).total_seconds()
if age < -300 or age > 24 * 60 * 60:
    raise SystemExit(5)
evidence = {
    "databaseMetadata": document,
    "maximumAgeSeconds": 86400,
    "observedAgeSeconds": int(max(age, 0)),
    "validatedAt": now.isoformat(timespec="seconds").replace("+00:00", "Z"),
}
payload = (json.dumps(evidence, ensure_ascii=True, sort_keys=True,
                      separators=(",", ":")) + "\n").encode("utf-8")
descriptor = os.open(
    destination,
    os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0),
    0o600,
)
try:
    os.write(descriptor, payload)
    os.fsync(descriptor)
finally:
    os.close(descriptor)
PY
}

validate_trivy_scan_report() {
    local report_path="$1" expected_image_id="$2" expected_os="$3"
    case "$expected_os" in alpine|debian) ;; *) return 1 ;; esac
    [ -f "$report_path" ] && [ ! -L "$report_path" ] || return 1
    "$PYTHON_COMMAND" -I -B - "$report_path" "$expected_image_id" "$expected_os" <<'PY'
import json
import os
import stat
import sys

path, expected_image_id, expected_os = sys.argv[1:]
info = os.lstat(path)
if not stat.S_ISREG(info.st_mode) or info.st_size <= 0 or info.st_size > 128 * 1024 * 1024:
    raise SystemExit(2)
with open(path, "rb") as handle:
    document = json.load(handle)
metadata = document.get("Metadata")
if not isinstance(metadata, dict) or metadata.get("ImageID") != expected_image_id:
    raise SystemExit(3)
results = document.get("Results")
if not isinstance(results, list) or not results:
    raise SystemExit(4)
os_inventory_seen = False
for result in results:
    if not isinstance(result, dict):
        raise SystemExit(5)
    vulnerabilities = result.get("Vulnerabilities")
    if vulnerabilities not in (None, []):
        raise SystemExit(6)
    target = result.get("Target")
    if not isinstance(target, str) or not target or target == "-":
        raise SystemExit(7)
    if result.get("Class") == "os-pkgs" and result.get("Type") == expected_os:
        packages = result.get("Packages")
        if not isinstance(packages, list) or not packages:
            raise SystemExit(8)
        os_inventory_seen = True
if not os_inventory_seen:
    raise SystemExit(9)
PY
}

reviewed_inventory_bounds() {
    local service="$1" architecture="$2" os_family="$3" image_id="$4"
    if [ "$TEST_MODE" = "1" ]; then
        case "$service" in
            qdrant-rollback|postgres-rollback)
                [ "${DIVA_STATEFUL_TEST_LEGACY_SCAN_CONTRACT:-reviewed}" = reviewed ] \
                    || return 1
                ;;
        esac
        printf 'os-pkgs:%s:1:1:1\n' "$os_family"
        return 0
    fi
    case "$service:$os_family:$architecture" in
        postgres-runtime:alpine:amd64|postgres-runtime:alpine:arm64)
            printf '%s\n' 'os-pkgs:alpine:46:46:1'
            return 0
            ;;
        postgres-migrate:alpine:amd64|postgres-migrate:alpine:arm64)
            printf '%s\n' 'os-pkgs:alpine:24:24:1'
            return 0
            ;;
    esac
    case "$service:$os_family:$architecture" in
        qdrant-runtime:debian:amd64|qdrant-runtime:debian:arm64)
            printf '%s\n' 'os-pkgs:debian:7:7:1'
            ;;
        qdrant-audit:alpine:amd64|qdrant-audit:alpine:arm64)
            printf '%s\n' 'os-pkgs:alpine:3:3:1'
            ;;
        api-a:alpine:amd64|api-a:alpine:arm64|api-b:alpine:amd64|api-b:alpine:arm64)
            # Preserve the immutable historical calibration fixture; new .NET 10
            # builds expose the application and framework dependencies as three files.
            if [ "$architecture:$image_id" = arm64:sha256:8bf53cacefe8e96227794e4fabd97e0c834dfbfdf426d6b73419485e0a6bf77a ]; then
                printf '%s\n' 'lang-pkgs:dotnet-core:13:13:3' \
                    'lang-pkgs:nuget:12:12:1' 'os-pkgs:alpine:21:21:1'
                return 0
            fi
            printf '%s\n' 'lang-pkgs:dotnet-core:9:9:3' \
                'os-pkgs:alpine:21:21:1'
            ;;
        api-gateway:alpine:amd64|api-gateway:alpine:arm64)
            printf '%s\n' 'os-pkgs:alpine:24:24:1'
            ;;
        web:alpine:amd64|web:alpine:arm64)
            printf '%s\n' 'os-pkgs:alpine:70:70:1'
            ;;
        qdrant-rollback:debian:arm64)
            [ "$image_id" = sha256:138fbed447b2b20020d431b9dafee347995dd2ae390c4edd9d7c76dff429f9c9 ] \
                || return 1
            printf '%s\n' 'lang-pkgs:node-pkg:665:665:1' \
                'os-pkgs:debian:92:92:1'
            ;;
        postgres-rollback:debian:arm64)
            [ "$image_id" = sha256:00ba258a66dac104fd5171074a0084462a64a1369d8513f3d0a634e2f24d15bc ] \
                || return 1
            printf '%s\n' 'lang-pkgs:gobinary:4:4:1' \
                'os-pkgs:debian:144:144:1'
            ;;
        # Every unlisted architecture/family/image tuple remains fail-closed.
        *) return 1 ;;
    esac
}

reviewed_legacy_finding_sha256() {
    local service="$1" architecture="$2" os_family="$3" image_id="$4" value
    case "$service" in qdrant-rollback|postgres-rollback) ;; *) return 1 ;; esac
    if [ "$TEST_MODE" = "1" ]; then
        [ "${DIVA_STATEFUL_TEST_LEGACY_SCAN_CONTRACT:-reviewed}" = reviewed ] \
            || return 1
        case "$service" in
            qdrant-rollback) value=${DIVA_STATEFUL_TEST_QDRANT_FINDING_SHA256:-} ;;
            postgres-rollback) value=${DIVA_STATEFUL_TEST_POSTGRES_FINDING_SHA256:-} ;;
        esac
        if [ -n "$value" ]; then
            case "$value" in *[!0-9a-f]* ) return 1 ;; esac
            [ "${#value}" -eq 64 ] || return 1
            printf '%s\n' "$value"
        fi
        return 0
    fi
    # Findings are allowed only for the exact offline rollback image IDs
    # reviewed from the one-time ARM64 calibration.  Candidate images retain
    # the normal zero-finding contract enforced by Trivy's non-zero exit code.
    case "$service:$architecture:$os_family:$image_id" in
        qdrant-rollback:arm64:debian:sha256:138fbed447b2b20020d431b9dafee347995dd2ae390c4edd9d7c76dff429f9c9)
            # The 2026-09-02 Trivy DB adds CVE-2026-16742 projections for
            # libsystemd0 and libudev1.  The vulnerable systemd-homed service is
            # absent from this exact offline-only rollback image contract.
            printf '%s\n' \
            '01f8c121ff73677fe215ebd1278dbab4fcd41e922fe7aceaa4d347ab4c012822' \
            '034573dabcf07de7b9e05715fe4821d2e982ca0620ddf4d2bd44088250ce1a97' \
            '03c949ee2f3cc4e0fce7c17c579a1f3120cffaa0735e5a732f8fb56b3c293465' \
            '08fc6b20850ebe27610a3a87d08f4e7efa6d2892fa262f1bc363dd34a8f1d924' \
            '0c78abaa172bdb13f6f2018ba1827ef6ff2b6dfa35fb7e74c98a9f42fc56dd6b' \
            '0cb4e4751d7dd0e79c5c64a4c59aba03dadb65ff7ab98ffb26fd56bcb0a22580' \
            '100d8630404ff121ce7ffd84e268c8d8de0a3b0637ab762e81db699b235ee090' \
            '12da5c8f0e87149dd3378b871c17f2051437970afa8835c55fa3ab0a566440a0' \
            '156f3a684a92a4a841242384edf7f7f4afb45e2029268eafbef312a596c47937' \
            '17e5be0729e2f67e900b5dd3dcf2b06e20e1f15faefdeb0b67f3d519c45a0337' \
            '1b413fe5feca8a43141716bef322db1aab7d011888f5d35eb72e22847384d523' \
            '1c2699d7365a2dfdc802503ce9e925b45c0b87da3b3e9c3b7fb88a0f1fe04596' \
            '1edab37b08f3aaf6eeec74eea594c57516b42751bb710def093032990cbc757c' \
            '2195f61a175fd410da7dea64a50518bc8c32660ae040340bd314f311d850aead' \
            '24b3c3708569e23dc71b0023f1625545e22858d9cd9f08e6a08e256388279cb7' \
            '2980782881a41107d60774d89cd49adac16d4597849be5d16f35a166d7bb41f8' \
            '2f8dd01bbc3eefaaf25d53f95e245aa06b37d0982a6aa7c2ab710341f829b034' \
            '308273adad64445d057ef62851e776b00bd7703c7ea81e9cdce691fff965e047' \
            '379afe27840094971d7ba5c543da3977cad0b336d44d39fca6e59ef5959d06b5' \
            '3e97ea5516f374d8844339562ad0187b9cda55a88f6bf7ecf89714be9a5f5856' \
            '401d2904185df47b2f21771d69a12573f65a2777adb78ef12e0a2fb5bc1000ff' \
            '417c5c0adabca297a2e94c18d21d268dde7884abc35c6ba413adedf73822b5c9' \
            '45c3f69da75c3f951cc9bfc1ed8fb687b9bac2efe31dea64e4aff43556b38089' \
            '4641b9031d2681793ae2f03f5eb802db945450d784c7a47df85bfaf45f03eb95' \
            '475797e9c4f43f87674ba593425e7b3c45064bc2db38f8f93004dc4292e3c777' \
            '47c873f2e6c6bfc2608186ee92b095e66109e72d7843f1ee7df704865541b292' \
            '49597ababbbf00658324946e819e2749fad72fefb8401229070ea2ab0a070b73' \
            '49d3d121d4647cfff6d7ac708e1c99f8ea4b581de203a24f4b2c9f6d2b65e4a3' \
            '4a5d63ac97bfd08e33ede9267c5047a0538c7d2f46c640fb6e3f9206df78a6c8' \
            '4db55127f25a11419d57d42712c59a2d37a2974aba6cd3236653244605cd5bcd' \
            '52185968f608b7f295114f3a0cafd6a1daabebb4426f7be69acb28468453afd0' \
            '52609fdbd354b476d9c00a47c81f9de1c9bd262b6770c372dbf68b30ce9ef064' \
            '5359a7ac87c17022c03862d6e55712ada615297151c119249c5c7f9b0e41fbd0' \
            '546cd62e8dd7e0c9dfbaf0be02f4a0a1b91e858eee9865e43b073b1b8d39ecda' \
            '557d1c70b2b54b1081f80adba165a8d2b3b798023dac019e847ed6b2b7deb713' \
            '58d30b071ff9f80120e976989e311c9c19aeb4d548840937984d47272beb31af' \
            '5a2852756519192df15e6b7f1aa13f3a81c73722b249ff1ac6ab87555296851d' \
            '5b1aeac614eabfd7f7dc52790dda3bbc14d1a4f030fa2c8de4bcbf0801af4c0f' \
            '5eff39e8187e3baef0882fa8db0c754b6c22f038edf8032f8ec678b89f72e19d' \
            '60870d2c5f501ab9257d05307fb19b9969a3fd5585eb9300af734d4712f4f3f7' \
            '62847ffdd01262733ca2629a1ed18a5847ccb9fffce63374d029834b5b0c69ff' \
            '6406a84197655552c729e89da5b1ec68b2141f7161e3a905f584be5081117efd' \
            '64fcff8d5ada261ff1d19179baeb299a184aa23862f6bf3d257f761c9e25f661' \
            '6c6eceda10499df05cd80b5c6f92c83fc3bcda3d70a1dc6ec249c37433342f67' \
            '6cb615e7877151dc14222e0722bd99e3931ac1a71b2b4fdd4d3098e35470484f' \
            '6fad563c569b30b5f547674ddfbd41d7fff5596da15c778ec48be21b14dc4384' \
            '72dda40b0b4fce9c8ba1ceb20e31494c892f65cf025cf199f9531fc8d9f381ee' \
            '736e07ce87a5f0ac35391b29210fa0458adb556100ff509e8763898f87870577' \
            '7ab4bfb91c95b6b08930f25c67cd5c37b89a57bc2f4d87b69311156ad39a56b1' \
            '7e4d5e3fff0f3f15d939cd62c363b2f7b80a61d48861ddfb74ebffc6760103c2' \
            '7f42b8de7c38a190a908b01ff0dc5a410f85da9d25bf95ad9cebe77827d6ad3c' \
            '80cd64782835b9204c057d0666b0341677cd06214e0f9970b1eae087cb38f732' \
            '828e7e893971dc662eefcf8dce8f4e86b0f03bcc52b5519fcab4ac4359a7c579' \
            '8450af0cde14c385ce72244d811d6eaf139270a6d62b58b4085ae5dfecce1f7b' \
            '8c70da0989d23551fe4805aafd35b1470088f4630a4dd4a82ebe8e827866a1eb' \
            '8e265bb425728ba41678d226fbe64aa48e176d85d063b80fb3bb727d7fdca043' \
            '8e7c508d2be10daebb063519195d5321c62e629b2d5ceca9f785aab9b9a1867e' \
            '8f3a53e834be1092cccc292bfc644792ebd3c40325bf2f5fd33b60e62a173946' \
            '91b1db51c4e092bd9bfe9cd8d883066e3d99452fb1a76fba17a789b44d6a6f9c' \
            '94d594cb80696d6254ff53357f0b3db17614e026dc1ba83f8bd703f5dc2b1f73' \
            '960186dceefbbfdd487704be2d6769f0197681c0735a5ff1ac9ae8f093f8107d' \
            '989012707ee8bed91ab6b3eb16c464efad926ad736fb9aba5ddb064d977d638c' \
            '989f3d18736d7d6366ec26106bae3202686835e273e5e77a0fed728063a26a3a' \
            '998c7d2ceadbaac53241d4d24679b8ed5a2340964b76af426c0ab086721cb67a' \
            '9a5a4de9745f0c9cf6ac34655106c5b2a2bb949daf99a42f1353d7148879a0ac' \
            '9b0457e3409dcafaf2f95baf32238fa82cb9ccb3967863d98c25df7c2ed8197f' \
            '9bd0ad2b0ace2aa0193edfae0fa4f32de87f6d32b394e014d431f8181d42a928' \
            '9c58b235d7463ad5397e694ba30dbf98e50590139507aac7d0f1a6ceea839ed2' \
            '9dccaa62ccd85c6418f30d842b783692ef5cef739806ceda9ddc5042281e6ab0' \
            '9f3e33eca94909d585823de09b11301869195604470192079122fc97d2e4d7bd' \
            '9fe2c9a607eea708e4a4b6bf9a767655b11358d99bd7d6421f3cc86e7fcbbb34' \
            'a0dbd570861e5dc90e05fe3166c319c2bbbdcc190b03c45afedc7ad36b90bd6e' \
            'a1c4a23aa2e6b1197c6fa6c0ecef531ded7d126d0323d520feb48b939f03972f' \
            'a383c28abd450784907d1ad5e4c30c94410309474f0c87b5dfb1ee47db2659df' \
            'a578a7fca993ef4bf4168d37e9ca9014a617ce2a5201a81b70d337469481cc41' \
            'a8149e12611702d5126b8ad83e551c8c852872bed61a7d73783835c87d49978f' \
            'a9e15f104a44a6b8be3e08d5cb1b4d5b749603f2d4d35fea5e0e6481251e6645' \
            'aa2996b4c9cffb351dc7fe95c1e815a4fe26a425de790bd779429d305ce59020' \
            'ad544905b2f8232179c9d39fbb4bc67a2f28e9a76b04fbe12389f5226d53c8be' \
            'af1f414f1fa79eb2aea0ac25a1ea20108d0d37a472061d78db6a008dffbc69a2' \
            'b040c2eb80e153694d22c213d7dbdb1fc4b77eb092c5d218b0268e116d1f5539' \
            'bacf1f1ceb5de6920df3c0e6c72a070b391aae45b93198b57b4e8a7b745959cc' \
            'bc853cb1bee5f96f614b2be8e58804af2a7c60b7f66d2153dce8f7946c871a3e' \
            'be1dd938ff5d89fc0f09986dc6825b42f916531d526ddb646ddc2c39028988d4' \
            'bec3c0838469fa0f1c3900876dfe15e5426e77a722504ae664c58b999c18fe70' \
            'c1e1fc3e0ded189345bb1c95e1cfcf6e2fba03029e6a3af3539dfb7387fe934d' \
            'c4c4399084bfabbab7a0303d6599e8cd0dcecef06bd005fc740989ca130bd467' \
            'c56d821aadba1b6bf5737e9fc4b086867452510be0fa56cd63ddd635211e28e7' \
            'c6c91d755110ad0738a0d77fce743c5309c5da610e70473b5cd63977e85ccaa6' \
            'c82e8d529c692a930e56134f2b9c881caabb45233bc7d60832c135428dab9159' \
            'c8c407fd5a38d09660a610335323099ae4519e3e10820f6a37758359a93fe522' \
            'cc3eb957cecb441d3a71b9e27ce1298f7979518a93e35aa9f6d83474c809879a' \
            'cdfaada11be701f0eb0d49672a6078786e83626e225e6300fcd4f74aff99758c' \
            'cf2ce868f9ad85c56ddc056cc44583b0d913b6c559b15b44bcc06fa623777b90' \
            'd57ddeea05c3a8ccf266d2d0a2b24e04b4f1e5aee195413658fae98063cda32d' \
            'd3b4c531b152a2ca7eaa7fb2b53d6ce972141f387facaeed2991145c2ec37d90' \
            'd70f3cf7cf628467ec296c3f6a21db8dfdea067183c9934fe3ad53243ab00a78' \
            'd78778ecde83b0674a31f9d4f21272cce1883b9f041d9fe52e5f9c9f0538a738' \
            'dd990c2e0594c0c6f1950218c13cbf725ae13b7ed313086c6deaf27d2b2e7b10' \
            'e0b5ca55b9386012db2f369e8f24de4faada59571839f8b2cbdb628f40c0b1a8' \
            'e18f81b70611390e97aa69f99d44be45802d07b46f24722b5fcf58750d210735' \
            'e2651d5b2b053131a15c83dd5806d965ffc0d723aac404c702b1afbbc122494f' \
            'e30cb901bae68bbac3bdfdc38d23f84595b68b792f4d2c256ea8ca2997449b74' \
            'e50c4f22a2fe9aedfd1dd2066012c6f8b17a4167933da81f0744dfc126b01e49' \
            'e5febbbd2b64a9d7416df5b90cfbe4d2304c5c13d1830c9f06e5215c7b0d523b' \
            'e66e6f6297cdf7b96d04e94f695f20e0271a2dd3a62d5cd016f8f0f0ab8377e2' \
            'e727da259d9e0e3eeb84343c215040cc695ad8aeac252ed62efa08a5957c4c48' \
            'e765d69e05bab0c3a5ede68cbf070db1d408a7fc511b7500e2e21260c23df2c9' \
            'eb710b8377af91e7dc38ab89c9a5b0fcf721a83f3cd31a6af138ab3fb9ac7259' \
            'ef4f81bc839f325a349eef9b292ac61d319a322adb139c0b6260f2665baa5c07' \
            'f37374ae2cfe712b5ee4411a8aa33d9297bbcd8c6e4c32160205c59745f32ce3' \
            'f37fe77f98c4dffa7ba3d13a1f3f07e218792055204c6f53a0ea7340164bd550' \
            'f7a2b229034beec27cc029b444844190982cdb43b96b75ce013fc88a9099f37e' \
            'fd1fc059787ef743d01cacc8933aa4a97cd033be1538c2af6356e9f96361657e'
            ;;
        postgres-rollback:arm64:debian:sha256:00ba258a66dac104fd5171074a0084462a64a1369d8513f3d0a634e2f24d15bc)
            # The same database adds exact libsystemd0/libudev1 projections to
            # this offline-only rollback image; systemd-homed is not present.
            printf '%s\n' \
            '00deed9f7614378b22ff364e134f124023c54f984155bcb78c1109938f1f8eee' \
            '0358e4d26d70a427a4ead13c2b044785a88941edc4465ddaed05f446cc0f17b1' \
            '07f3b597a365e4c2a00faa7ae82ffbbf6094d062dc1cbfb9c38cdd3c88c3b009' \
            '0fb991c3578aa5466ae6822198d10e53bcac733bc62d210486c6664d133408b4' \
            '1389bf4ee39cf6a9ee08cfd5aa000f6f8df01c8722292676f35c3e04e91327da' \
            '14158fc81000eb06c5d1ff0c23d77d7d8277a2ad9ac93667b9b7ecb65908eb89' \
            '16572ed13f111127ee34844d2348d7b01acd1572005e719d84e49fd1be97aee9' \
            '16fff6dc60c132f8c5c19323c24bba6108f25783a37ddd638f5ecea9fad991f1' \
            '1afa6a11ecbc484970022d4af4240c0d0e2fc4c45327eb19ba7a52819fab7913' \
            '1cec2ca91a39f3b91a5520aa77516208c201f0932a38b7b00bf7fe91b30b10db' \
            '209c8a7bf2b330dcb1d3a3ec2833000cad7af0f66de48e907a960f6258030bf5' \
            '26a0d3c6b20be4f7635c30970c924675b9b1b9b982d8106c301a765293568435' \
            '291feecc1746da6cacbacf391acdefa6a7e4959bc1a4d30ee21d60373b698212' \
            '2925b6b5efa7746bfcc9410042504c16e90ccdab5e9ddbd81912723f89e6b7d1' \
            '2d6e7bf21c97e198618a5a02f4ecfe81b5b0763a999a3135d679a60532a54b3a' \
            '305aa7b72760db2ed6fb8449df4474ddeb7ba737939eea311de0d600e207bf24' \
            '31da332e359598dec4741a4e9fbf8bb567e236856ed1491b2dfbbcfdd692bd89' \
            '327b5e2fd4fd4bdc84e5bcf3149943c3873ed1fab1f61046343918942071ab8b' \
            '34c80b4437c875ab3acfce2e29811bcce19bc30fe6314ebb24ebe114294e60b2' \
            '3a1571d0de2bf7969970bcc4d9c99edd75be9a1a0408ab78edcd6f225b2c7500' \
            '3a21615704c8eaee1ff3b43456e7825a83a07e6972b59f7599017e5205f7db27' \
            '3a58f7e34fe868c292f50fa385fb35119cfba6f6e10c1c510f849247cff579db' \
            '40760a843a5e1c58361232eb08e46f67389ebdeeed8cf94a5c50a037de3a7b79' \
            '4434c923e4729c411aa23a46ad3e383adbe764097811b8889d8aa1babc87979c' \
            '44d1f76e09b0b22cc9c799c29d92464c6e9b9ad1fc0995cab27470b4f5902e6e' \
            '46500e301595f9abe2b3082f48926fa650e8bb0f8f477274108bd10b8596aea0' \
            '46d0b4a407376552020079d46ffbb802dad703cb4ca4ba61387cd1839859e745' \
            '47837296cc4b6db9a6bac438a05d758f807311c49f6ecf03be73dad776faef87' \
            '4b8c6df51a4393b0c0aebf395bd4a7acf3ce58105f1bee1244e05ea6a8f7e757' \
            '4fe53d48e85f6f344ae37004d8909d95834184219902327e82dd31f78175ea9c' \
            '50e1405500757737fbadfd228e7323e2590a1eba76c6d859e10039e9cfa6d995' \
            '545b72454d43e9454242b446e2640ec793cc21eb4016c18da4619ae36c99aa58' \
            '56de263f312ab4ef6fdb38be428c067fa30005a02acb98bcf572a63d4f71efef' \
            '5ea19f59078315c1aa4c1020c17efea0bb3488ac56a8456aeb1d86857b2afa53' \
            '63604e4b35287310548d8b6478cffe8ac3ada072ac3affa0c4c215a4aaa221f0' \
            '64167b7991fe225366bf7e626dd6f0dc543a6126d5c5e99289b1dfe16d8edea7' \
            '647b6c38e0e6b423b173bc5c257b98a626bdaeafeff38007906ee03e87f2f0b5' \
            '64b219466f41e6fcd87668bf9fdd16b7df0fe7274222b40ccc955c974c4ba25f' \
            '65e561f73b9b0c9100e3200d48c912c25b3839d134710341ba6c3bd445d54422' \
            '6a2fc2df82eb859e8352141116b4f6e28cb2ac49b371b69d20c6d41e11998ed4' \
            '71038fb4a9c3074c58bd3ec2a1e6a629560934a410d88357bb0650bddc871bc9' \
            '7113b09cc6174320bde1480becc7aa7eb4c5c74933945e5e34cce944730ce9cd' \
            '78f0a42d5b0b600cf6e7481e275fda609c2d2192e2ae8e8cca08ce655727b2d1' \
            '79774aa63472baaefb3a92c793393333d8787d9993563ebe9b4f00aa64ae3d82' \
            '79c37708bd9cd64e323b11eb774845f518cadcbaeef35b021111af6c0fc87444' \
            '7ff09de4ebe1270e32e9ed2abc06bd3bc9c1228966e60cba94f35589877e4cd4' \
            '81eb20352f5fc979a047fe27d2825bdb6949cbb219766a16081fe5dbe7549e91' \
            '84ae129db7df6bd6203dec09df864640b58ed205c0126ff445429065eeaea5ee' \
            '851107ce1dbf6eb3f38d8e242082d531dd63ad7e299feaef6fa1baf2cac4663a' \
            '885a1009fba6c2d51f65ec433c6084d7276a9675da0d5d8090af339c8c406cec' \
            '88adcd56eeefba96310fc38a5161faf9e5e6bf6d1192a017a92638947ab2b74a' \
            '8c75834aa790dbf3c27c60bd2403efcf5c56472cceeb69331be70c2e499e0963' \
            '9725022b434c5f2bd5c9496b5a484e7cd91a299fd3ae6d90d52bd0ffb9280ff0' \
            '98d27299008f20dcae0d85b594d6714d84b575c07e0ec135d88f5ca4ad5f80c8' \
            '9b5d075d7f5a1e574ade0397ce2fee35c690d9a00f47dfc09ed3938c7adc81ac' \
            '9bb0f5b49dac54f8734bfc65d7bb35c3e0266aa316a6b30bd501afbb2f463e1b' \
            '9ec11a6ce83a597cf38f00ac31daf928a05a72e976157c1018003aa9a8de05aa' \
            '9f02341ea3891c79fd3770484edea04738d349cf5220624c08936f1ca97f5f8d' \
            '9f7c083ac3ee140b192896343c79e44e23085d1fb67320ea6a17a7efda9b5b97' \
            'a2b640a3a252114816cd15acc56c54b478969a747865937f5eb97bb68d79f9ee' \
            'a52e1bfe3f04456b0ac8264388e541950136677b43c6ce2d84c5cc911f661d94' \
            'a7319484ac9da237334c1079e3e17e1797de428dee29cb1faf58e2892d48b18b' \
            'a78a1dc981503ec10a864e9f9eafcd8b3e63de736be53eeb327458f494839282' \
            'a9644c29523fa9911d2b47cec279404f2d83c790c426032d8cfbb9d87f894227' \
            'ada22b586a1c058987ca76af8254dbedf700ffc74cb1a369bf037f9b910109b8' \
            'b07911a0c5a44f5748d86711800af2db9c330930c33c388a0697e00a6274b30d' \
            'b576fb54319c45f97d48fdf2779bd2de2f4905ab5e4d868709a07d7f692f7b93' \
            'b735b42a188645f4214fb11cfe6f4406a05f96e60b92488eb76b879f2acb8d55' \
            'b95ce43cbc9cd11cf52923b933f813c22f903d3250792dacd2c79066209291a9' \
            'bb73aa9f5badad10f79b85e5d2ae62f1503212b04539fa6425efe0c5701fb413' \
            'c37a4d143be8bbd93fbca06480baa2ce7eca36a124f7ff700e1d1a54e268c1cc' \
            'c53729d3851b7823d33fb49ae429e6b94499f3bb80529f611d1c0373d5aecf18' \
            'c7889e37ea5dfa09cb67ca121114d5aa56dbf1502a865fff525cbb327820b249' \
            'c82abd42f78c281491d204c55820ccc18b0a046996f150db6da0087d7c7d25f8' \
            'cb1e3bba9e57ff78f4a83e64b10e5ed2d856bccdd683f0006d2c814bea239735' \
            'cb4a833df805c4a942480955d4ebc73f51a9384a9971aeb71e17c1d3f76c00a3' \
            'cdff53ee916bb12c4ed1304aa25f81c86d8b553ccca41de9af4d19f6b1fd012e' \
            'd1eaa61e9f0220b53fef113fa10295abe2fdce43bbe0e06ca2a9044ae3baa688' \
            'd45e0a2e875323dfb72c74e9603b3bfe0d1e56e00a57d11f135f0f94e5e985f8' \
            'd5018189775a8c3eb08165bac3b3ebca01914501cb87a0d318b2c581a48f071a' \
            'd7533b988d289ccf7c5fcf84e6d6a167d73c3568a5d32967ceafa46b3aebf267' \
            'e5b30dd449644ce915cc084dfe0e1a20ee7c5e6259adb3e0b4d115a455374f83' \
            'e79d022751df7c5fd49ac5dfa4fc396775ae2e99bd44bb5a19d0cb3fbf7a51d1' \
            'ee127d59370756c15a918df5e7b18e58f19ceb930f17fbc1266c6b199da144bd' \
            'f47aca2c73e131b0f9aea6e2eada554372664983c47d76974f5e54a05d47db0c' \
            'f47f73fa79990c214b1d0993ec2076ef144db60b4887a0b1771e691951e9a06c' \
            'f673b7df5f482b588ffc62c3eb6bd6ffbf9303bdd0a8212aeb65650d8a100d5a' \
            'f76fcc45804fb051bfb6ff322bc4d912649653c9882e502adfc092ec2d71f927' \
            'f8407278eb265783a368bfd9deaa51759c1e95adeb468633c2db18f0ba4b6515' \
            'f885d8917eac4813c1d6f28167b662b1a5fe219410e7c3ac757ad63df2dec626' \
            'fc68062213dbd7d79e8a96d07d5bbd5d753a76624bfc2a607fd1d2285877af74' \
            'fc97058064205d668845636e8abc07d3202b60629e76be93e8fc25b41a0af71c'
            ;;
        *) return 1 ;;
    esac
}

prepare_image_scan_database() {
    TRIVY_RUN_CACHE="$RUN_DIR/trivy-cache"
    TRIVY_EMPTY_CONFIG="$RUN_DIR/trivy-empty.yaml"
    TRIVY_EMPTY_IGNORE="$RUN_DIR/trivy-empty.ignore"
    [ ! -e "$TRIVY_RUN_CACHE" ] && [ ! -L "$TRIVY_RUN_CACHE" ] || return 1
    mkdir "$TRIVY_RUN_CACHE" || return 1
    chmod 700 "$TRIVY_RUN_CACHE" || return 1
    : > "$TRIVY_EMPTY_CONFIG"
    : > "$TRIVY_EMPTY_IGNORE"
    chmod 600 "$TRIVY_EMPTY_CONFIG" "$TRIVY_EMPTY_IGNORE" || return 1
    TRIVY_SCANNER_SHA=$(sha256sum "$TRIVY_COMMAND" | awk '{print $1}') || return 1
    case "$TRIVY_SCANNER_SHA" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#TRIVY_SCANNER_SHA}" -eq 64 ] || return 1
    if [ "$TEST_MODE" = "1" ]; then
        run_bounded_command "$BUILD_TIMEOUT_SECONDS" env -i \
            PATH=/usr/bin:/bin "FAKE_STATE=${FAKE_STATE:-}" \
            "FAKE_SCENARIO=${FAKE_SCENARIO:-}" \
            "$TRIVY_COMMAND" --config "$TRIVY_EMPTY_CONFIG" \
            --cache-dir "$TRIVY_RUN_CACHE" image --download-db-only \
            || return 1
    else
        run_bounded_command "$BUILD_TIMEOUT_SECONDS" env -i \
            PATH=/usr/bin:/bin HOME="$RUN_DIR/trivy-home" \
            XDG_CACHE_HOME="$RUN_DIR/trivy-xdg-cache" \
            "$TRIVY_COMMAND" --config "$TRIVY_EMPTY_CONFIG" \
            --cache-dir "$TRIVY_RUN_CACHE" image --download-db-only \
            || return 1
    fi
    [ -f "$TRIVY_RUN_CACHE/db/metadata.json" ] \
        && [ ! -L "$TRIVY_RUN_CACHE/db/metadata.json" ] \
        && [ -f "$TRIVY_RUN_CACHE/db/trivy.db" ] \
        && [ ! -L "$TRIVY_RUN_CACHE/db/trivy.db" ] || return 1
    chmod -R go-rwx "$TRIVY_RUN_CACHE" || return 1
    if [ "$TEST_MODE" != "1" ]; then
        [ "$(stat -c '%u:%g:%a' "$TRIVY_RUN_CACHE")" = 0:0:700 ] || return 1
        unsafe_scan_cache=$(find "$TRIVY_RUN_CACHE" -xdev \
            \( -type l -o ! -user root -o ! -group root -o -perm /077 \) \
            -print -quit) || return 1
        [ -z "$unsafe_scan_cache" ] || return 1
    fi
    durable_sync_path "$TRIVY_RUN_CACHE/db/metadata.json" || return 1
    durable_sync_path "$TRIVY_RUN_CACHE/db/trivy.db" || return 1
    durable_sync_path "$TRIVY_RUN_CACHE/db" || return 1
    durable_sync_path "$TRIVY_RUN_CACHE" || return 1
}

write_scan_calibration_evidence() {
    local service="$1" report="$2" image_id="$3" architecture="$4" \
        expected_os="$5" expected_family="$6" allow_findings="$7" output="$8"
    case "$allow_findings" in 0|1) ;; *) return 1 ;; esac
    "$PYTHON_COMMAND" -I -B - "$service" "$report" "$image_id" "$architecture" \
        "$expected_os" "$expected_family" "$allow_findings" \
        "$IMAGE_SCAN_VALIDATOR_RELEASE" \
        "$TRIVY_RUN_CACHE/db/metadata.json" \
        "$TRIVY_RUN_CACHE/db/trivy.db" "$output" <<'PY'
import hashlib
import importlib.util
import json
import os
import stat
import sys

(service, report_path, image_id, architecture, expected_os, expected_family,
 allow_findings_text, validator_path, metadata_path, database_path,
 output_path) = sys.argv[1:]
allow_findings = allow_findings_text == "1"
if allow_findings_text not in {"0", "1"}:
    raise RuntimeError("invalid calibration finding policy")
if allow_findings and service not in {"qdrant-rollback", "postgres-rollback"}:
    raise RuntimeError("only rollback images may calibrate vulnerability findings")
MAX_TRIVY_DATABASE_BYTES = 2 * 1024 * 1024 * 1024
spec = importlib.util.spec_from_file_location("diva_image_scan_validator", validator_path)
if spec is None or spec.loader is None:
    raise RuntimeError("image scan validator helper cannot be loaded")
validator = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = validator
spec.loader.exec_module(validator)

def open_plain(path, maximum):
    before = os.lstat(path)
    if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
            or before.st_size <= 0 or before.st_size > maximum):
        raise RuntimeError(f"unsafe scan artifact: {path}")
    flags = (os.O_RDONLY | getattr(os, "O_CLOEXEC", 0)
             | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
    descriptor = os.open(path, flags)
    opened = os.fstat(descriptor)
    if (opened.st_dev, opened.st_ino, opened.st_mode, opened.st_nlink, opened.st_size) != (
        before.st_dev, before.st_ino, before.st_mode, before.st_nlink, before.st_size
    ):
        os.close(descriptor)
        raise RuntimeError(f"scan artifact changed while opening: {path}")
    return descriptor, opened

def consume_plain(path, maximum, *, capture):
    descriptor, opened = open_plain(path, maximum)
    digest = hashlib.sha256()
    payload = bytearray() if capture else None
    remaining = opened.st_size
    try:
        while remaining:
            chunk = os.read(descriptor, min(1024 * 1024, remaining))
            if not chunk:
                raise RuntimeError(f"scan artifact was truncated: {path}")
            digest.update(chunk)
            if payload is not None:
                payload.extend(chunk)
            remaining -= len(chunk)
        if os.read(descriptor, 1):
            raise RuntimeError(f"scan artifact grew while reading: {path}")
        after = os.fstat(descriptor)
        if (after.st_dev, after.st_ino, after.st_mode, after.st_nlink, after.st_size) != (
            opened.st_dev, opened.st_ino, opened.st_mode, opened.st_nlink, opened.st_size
        ):
            raise RuntimeError(f"scan artifact changed while reading: {path}")
    finally:
        os.close(descriptor)
    return (bytes(payload) if payload is not None else None), digest.hexdigest()

report_raw, report_sha256 = consume_plain(
    report_path, 128 * 1024 * 1024, capture=True
)
metadata_raw, metadata_sha256 = consume_plain(
    metadata_path, 1024 * 1024, capture=True
)
_, database_sha256 = consume_plain(
    database_path, MAX_TRIVY_DATABASE_BYTES, capture=False
)
report = json.loads(report_raw)
if report.get("SchemaVersion") != 2 or report.get("ArtifactType") != "container_image":
    raise RuntimeError("scan report schema is not exact")
metadata = report.get("Metadata")
if not isinstance(metadata, dict) or metadata.get("ImageID") != image_id:
    raise RuntimeError("scan report image ID is not exact")
image_config = metadata.get("ImageConfig")
os_document = metadata.get("OS")
if not isinstance(image_config, dict) or not isinstance(os_document, dict):
    raise RuntimeError("scan report platform metadata is missing")
if image_config.get("architecture") != architecture or image_config.get("os") != expected_os:
    raise RuntimeError("scan report platform changed")
family = os_document.get("Family")
if not isinstance(family, str) or not family:
    raise RuntimeError("scan report OS family is missing")
if expected_family != "auto" and family != expected_family:
    raise RuntimeError("scan report OS family changed")
inventory = {}
total = 0
findings = []
results = report.get("Results")
if not isinstance(results, list) or not results:
    raise RuntimeError("scan report results are empty")
for result in results:
    if not isinstance(result, dict):
        raise RuntimeError("scan result is malformed")
    key = (result.get("Class"), result.get("Type"))
    if not all(isinstance(value, str) and value for value in key):
        raise RuntimeError("scan inventory key is invalid")
    target = result.get("Target")
    if not isinstance(target, str) or not target or target == "-" or len(target) > 4096:
        raise RuntimeError("scan target is invalid")
    packages = result.get("Packages")
    if not isinstance(packages, list) or not packages:
        raise RuntimeError("scan inventory is empty")
    for package in packages:
        if (not isinstance(package, dict) or not isinstance(package.get("Name"), str)
                or not package.get("Name") or not isinstance(package.get("Version"), str)
                or not package.get("Version")):
            raise RuntimeError("scan package inventory is malformed")
    row = inventory.setdefault(key, {"packageCount": 0, "resultCount": 0})
    row["packageCount"] += len(packages)
    row["resultCount"] += 1
    total += len(packages)
    vulnerabilities = result.get("Vulnerabilities")
    if vulnerabilities is None:
        vulnerabilities = []
    if not isinstance(vulnerabilities, list):
        raise RuntimeError("scan findings are malformed")
    if vulnerabilities and not allow_findings:
        raise RuntimeError("non-rollback calibration contains a vulnerability finding")
    for vulnerability in vulnerabilities:
        projection = validator.canonical_finding_projection(result, vulnerability)
        findings.append({
            **projection,
            "sha256": validator.finding_fingerprint_sha256(result, vulnerability),
        })
        if len(findings) > 10000:
            raise RuntimeError("scan finding count exceeds the calibration safety limit")
evidence = {
    "architecture": architecture,
    "databaseMetadataSha256": metadata_sha256,
    "databaseSha256": database_sha256,
    "imageId": image_id,
    "findings": sorted(findings, key=lambda item: (
        item["sha256"], item["Target"], item.get("PkgName") or ""
    )),
    "highCriticalCount": len(findings),
    "inventory": [
        {"class": key[0], "type": key[1], **inventory[key]}
        for key in sorted(inventory)
    ],
    "os": expected_os,
    "osFamily": family,
    "packageCount": total,
    "reportSha256": report_sha256,
    "service": service,
    "status": "requires-reviewed-exact-inventory-and-finding-contract",
}
payload = (json.dumps(evidence, ensure_ascii=True, sort_keys=True,
                      separators=(",", ":")) + "\n").encode()
descriptor = os.open(
    output_path,
    os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0),
    0o600,
)
try:
    os.write(descriptor, payload)
    os.fsync(descriptor)
finally:
    os.close(descriptor)
PY
}

scan_exact_image() {
    local service="$1" source_reference="$2" expected_image_id="$3" \
        expected_family="$4" before_id after_id architecture expected_os report receipt \
        validation_result verification_result started_at completed_at actual_family bounds \
        inventory_bound receipt_sha calibration scan_exit_code allow_findings \
        finding_contract_reviewed finding_sha256 allowed_finding
    case "$service" in
        qdrant-rollback|postgres-rollback)
            scan_exit_code=0
            allow_findings=1
            ;;
        *)
            scan_exit_code=1
            allow_findings=0
            ;;
    esac
    before_id=$(query_image_id "$source_reference") || return 1
    [ "$before_id" = "$expected_image_id" ] || return 1
    architecture=$(run_bounded_docker_read image inspect --format '{{.Architecture}}' \
        "$expected_image_id") || return 1
    if [ "$TEST_MODE" = "1" ]; then
        case "$architecture" in amd64|arm64) ;; *) return 1 ;; esac
    else
        [ "$architecture" = arm64 ] || return 1
    fi
    expected_os=$(run_bounded_docker_read image inspect --format '{{.Os}}' \
        "$expected_image_id") || return 1
    [ "$expected_os" = linux ] || return 1
    report="$RUN_DIR/evidence/image-scan-$service.json"
    receipt="$RUN_DIR/evidence/image-scan-$service.receipt.json"
    validation_result="$RUN_DIR/evidence/image-scan-$service.validation.json"
    verification_result="$RUN_DIR/evidence/image-scan-$service.verification.json"
    for target in "$report" "$receipt" "$validation_result" "$verification_result"; do
        [ ! -e "$target" ] && [ ! -L "$target" ] || return 1
    done
    started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    if [ "$TEST_MODE" = "1" ]; then
        run_bounded_command "$BUILD_TIMEOUT_SECONDS" env -i \
            PATH=/usr/bin:/bin "FAKE_STATE=${FAKE_STATE:-}" \
            "FAKE_SCENARIO=${FAKE_SCENARIO:-}" \
            "$TRIVY_COMMAND" --config "$TRIVY_EMPTY_CONFIG" \
            --cache-dir "$TRIVY_RUN_CACHE" image --ignorefile "$TRIVY_EMPTY_IGNORE" \
            --skip-db-update --image-src docker --scanners vuln \
            --severity HIGH,CRITICAL --format json --list-all-pkgs \
            --exit-code "$scan_exit_code" \
            --output "$report" "$expected_image_id" || return 1
    else
        run_bounded_command "$BUILD_TIMEOUT_SECONDS" env -i \
            PATH=/usr/bin:/bin HOME="$RUN_DIR/trivy-home" \
            XDG_CACHE_HOME="$RUN_DIR/trivy-xdg-cache" \
            "$TRIVY_COMMAND" --config "$TRIVY_EMPTY_CONFIG" \
            --cache-dir "$TRIVY_RUN_CACHE" image --ignorefile "$TRIVY_EMPTY_IGNORE" \
            --skip-db-update --image-src docker --scanners vuln \
            --severity HIGH,CRITICAL --format json --list-all-pkgs \
            --exit-code "$scan_exit_code" \
            --output "$report" "$expected_image_id" || return 1
    fi
    completed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    chmod 600 "$report" || return 1
    durable_sync_path "$report" || return 1
    after_id=$(query_image_id "$source_reference") || return 1
    [ "$after_id" = "$expected_image_id" ] || return 1
    actual_family=$("$PYTHON_COMMAND" -I -B -c \
        'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["Metadata"]["OS"]["Family"])' \
        "$report") || return 1
    case "$actual_family" in ''|*[!a-zA-Z0-9_.-]*) return 1 ;; esac
    [ "$expected_family" = auto ] || [ "$actual_family" = "$expected_family" ] || return 1
    bounds=$(reviewed_inventory_bounds "$service" "$architecture" "$actual_family" \
        "$expected_image_id" 2>/dev/null) || bounds=""
    finding_contract_reviewed=true
    finding_sha256=""
    if [ "$allow_findings" = 1 ]; then
        if ! finding_sha256=$(reviewed_legacy_finding_sha256 "$service" \
            "$architecture" "$actual_family" "$expected_image_id" 2>/dev/null); then
            finding_contract_reviewed=false
            finding_sha256=""
        fi
    fi
    if [ -z "$bounds" ] || [ "$finding_contract_reviewed" != true ]; then
        calibration="$RUN_DIR/evidence/image-scan-$service.calibration.json"
        [ ! -e "$calibration" ] && [ ! -L "$calibration" ] || return 1
        write_scan_calibration_evidence "$service" "$report" "$expected_image_id" \
            "$architecture" "$expected_os" "$expected_family" "$allow_findings" \
            "$calibration" || return 1
        chmod 600 "$calibration" || return 1
        durable_sync_path "$calibration" || return 1
        SCAN_CALIBRATION_REQUIRED=true
        record_state "image_scan.$service.calibration_sha256" \
            "$(sha256sum "$calibration" | awk '{print $1}')"
        return 0
    fi
    set -- "$PYTHON_COMMAND" -I -B "$IMAGE_SCAN_VALIDATOR_RELEASE" validate \
        --service "$service" --expected-image-id "$expected_image_id" \
        --expected-architecture "$architecture" --expected-os "$expected_os" \
        --expected-os-family "$actual_family" --report "$report" \
        --db-metadata "$TRIVY_RUN_CACHE/db/metadata.json" \
        --db "$TRIVY_RUN_CACHE/db/trivy.db" --receipt "$receipt"
    for inventory_bound in $bounds; do
        set -- "$@" --inventory-bound "$inventory_bound"
    done
    for allowed_finding in $finding_sha256; do
        set -- "$@" --allowed-finding-sha256 "$allowed_finding"
    done
    set -- "$@" --scanner-version 0.74.0 --scanner-sha256 "$TRIVY_SCANNER_SHA" \
        --scan-started-at "$started_at" --scan-completed-at "$completed_at"
    "$@" > "$validation_result" || return 1
    chmod 600 "$receipt" "$validation_result" || return 1
    receipt_sha=$(sha256sum "$receipt" | awk '{print $1}') || return 1
    "$PYTHON_COMMAND" -I -B "$IMAGE_SCAN_VALIDATOR_RELEASE" verify \
        --service "$service" --expected-image-id "$expected_image_id" \
        --expected-architecture "$architecture" --expected-os "$expected_os" \
        --expected-os-family "$actual_family" --report "$report" \
        --db-metadata "$TRIVY_RUN_CACHE/db/metadata.json" \
        --db "$TRIVY_RUN_CACHE/db/trivy.db" --receipt "$receipt" \
        --expected-receipt-sha256 "$receipt_sha" \
        --maximum-receipt-age-seconds 21600 > "$verification_result" || return 1
    chmod 600 "$verification_result" || return 1
    durable_sync_path "$receipt" || return 1
    durable_sync_path "$validation_result" || return 1
    durable_sync_path "$verification_result" || return 1
    record_state "image_scan.$service.receipt_sha256" "$receipt_sha"
}

verify_exact_image_scan_receipt() {
    local service="$1" source_reference="$2" expected_image_id="$3" report receipt \
        receipt_sha architecture expected_os actual_family count verification_result
    [ "$(query_image_id "$source_reference")" = "$expected_image_id" ] || return 1
    report="$RUN_DIR/evidence/image-scan-$service.json"
    receipt="$RUN_DIR/evidence/image-scan-$service.receipt.json"
    verification_result="$RUN_DIR/evidence/image-scan-$service.reverification.json"
    [ ! -e "$verification_result" ] && [ ! -L "$verification_result" ] || return 1
    count=$(grep -Fc "image_scan.$service.receipt_sha256=" "$STATE_FILE") || return 1
    [ "$count" -eq 1 ] || return 1
    receipt_sha=$(awk -F= -v key="image_scan.$service.receipt_sha256" \
        '$1 == key { print $2 }' "$STATE_FILE") || return 1
    case "$receipt_sha" in ''|*[!0-9a-f]*) return 1 ;; esac
    [ "${#receipt_sha}" -eq 64 ] || return 1
    architecture=$(run_bounded_docker_read image inspect --format '{{.Architecture}}' \
        "$expected_image_id") || return 1
    expected_os=$(run_bounded_docker_read image inspect --format '{{.Os}}' \
        "$expected_image_id") || return 1
    [ "$expected_os" = linux ] || return 1
    if [ "$TEST_MODE" != "1" ]; then
        [ "$architecture" = arm64 ] || return 1
    fi
    actual_family=$("$PYTHON_COMMAND" -I -B -c \
        'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["Metadata"]["OS"]["Family"])' \
        "$report") || return 1
    "$PYTHON_COMMAND" -I -B "$IMAGE_SCAN_VALIDATOR_RELEASE" verify \
        --service "$service" --expected-image-id "$expected_image_id" \
        --expected-architecture "$architecture" --expected-os "$expected_os" \
        --expected-os-family "$actual_family" --report "$report" \
        --db-metadata "$TRIVY_RUN_CACHE/db/metadata.json" \
        --db "$TRIVY_RUN_CACHE/db/trivy.db" --receipt "$receipt" \
        --expected-receipt-sha256 "$receipt_sha" \
        --maximum-receipt-age-seconds 21600 > "$verification_result" || return 1
    chmod 600 "$verification_result" || return 1
    durable_sync_path "$verification_result" || return 1
}

verify_all_exact_image_scan_receipts() {
    verify_exact_image_scan_receipt qdrant-runtime "$QDRANT_CANDIDATE_IMAGE" \
        "$NEW_QDRANT_ID" || return 1
    verify_exact_image_scan_receipt qdrant-audit "$QDRANT_AUDIT_TOOL_IMAGE" \
        "$NEW_QDRANT_AUDIT_ID" || return 1
    verify_exact_image_scan_receipt postgres-runtime "$POSTGRES_CANDIDATE_IMAGE" \
        "$NEW_POSTGRES_ID" || return 1
    verify_exact_image_scan_receipt postgres-migrate "$POSTGRES_MIGRATE_CANDIDATE_IMAGE" \
        "$NEW_POSTGRES_MIGRATE_ID" || return 1
    verify_exact_image_scan_receipt qdrant-rollback "$old_qdrant_scan_image_id" \
        "$old_qdrant_scan_image_id" || return 1
    verify_exact_image_scan_receipt postgres-rollback "$old_postgres_scan_image_id" \
        "$old_postgres_scan_image_id" || return 1
    verify_exact_image_scan_receipt api-a "$API_A_BRIDGE_IMAGE_ID" \
        "$API_A_BRIDGE_IMAGE_ID" || return 1
    verify_exact_image_scan_receipt api-b "$API_B_BRIDGE_IMAGE_ID" \
        "$API_B_BRIDGE_IMAGE_ID" || return 1
    verify_exact_image_scan_receipt api-gateway "$api_gateway_image_id" \
        "$api_gateway_image_id" || return 1
    verify_exact_image_scan_receipt web "$web_image_id" "$web_image_id"
}
