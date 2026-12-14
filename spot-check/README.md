# 스팟체크 (spot-check)

웹에 들어가면 그 순간의 위치를 기록하고, 같은 방 사람들끼리 지도에서 서로의 최근 위치·거리·「몇 분 전」을 보는 페이지.
젠리·아이쉐어링처럼 백그라운드 추적은 하지 않고, **체크인 방식**으로만 동작한다.

- 라이브: https://bianchi0221-hub.github.io/study.jo/spot-check/
- 기술: 정적 HTML/CSS/JS + Leaflet(로컬 vendored) + ntfy.sh (별도 서버 없음)

## 동작

1. 첫 화면에서 **방 코드 + 방 비밀번호 + 닉네임 + 이모지**를 넣는다. (이 기기의 `localStorage`에만 저장)
2. 방 코드(소문자·공백 제거)와 비밀번호로 두 가지를 파생한다.
   - **토픽 이름**: `SHA-256("spotcheck.topic.v1|" + 코드 + "\0" + 비밀번호)` → `sc` + hex 앞 30자 (ntfy 토픽)
   - **암호화 키**: `PBKDF2-HMAC-SHA-256(비밀번호, salt="spotcheck.key.v1|"+코드, 150,000회, 256bit)` → AES-GCM 키
3. 「지금 위치 찍기」를 누르면 `{위치, 정확도, 닉네임, 이모지, 시각, 기기 id}`를 JSON으로 만들어
   **AES-GCM(256)으로 암호화**한 뒤 `iv.암호문` base64 한 덩어리만 ntfy.sh에 올린다. (평문 위치는 서버에 남지 않음)
4. 다른 기기는 `GET https://ntfy.sh/<토픽>/json?poll=1&since=12h` 로 최근 12시간 메시지를 받아
   같은 키로 복호화하고, 기기 id별 **가장 최근 기록**만 지도에 핀으로 그린다.
5. 「내 위치 지우기」/「방 나가기」는 `t:"bye"` 툼스톤을 하나 올려 친구 지도에서 핀을 지운다.
   지운 뒤에는 30분 동안 자동 체크인을 하지 않아(새로고침해도 다시 안 찍힌다), 직접 버튼을 누르면 다시 찍힌다.

- ntfy.sh 무료 캐시 보관은 **12시간**이라, 그 뒤로는 기록이 서버에서 사라진다.
- 익명 게시 한도(ntfy.sh): IP당 **250개/일**, 순간 60회/5분. 체크인은 1회 = 1메시지.
  (`Cache: yes`로 올려야 poll로 다시 읽힌다.)

## 파일

```
index.html                화면 전체(첫 화면 + 지도 화면 + 설정 시트)
assets/app.css            스타일 (room-guard와 같은 웹뷰 폭 보정 토큰 사용)
assets/app.js             암호화·ntfy 통신·지도·UI
assets/vendor/leaflet/    Leaflet 1.9.4 (CDN 대신 로컬)
manifest.webmanifest      PWA (홈 화면에 추가)
sw.js                     오프라인 셸 캐시 (같은 출처만, 네트워크 우선)
icons/                    앱 아이콘
```

## 웹뷰(피클 앱) 폭 보정

`room-guard`와 동일한 방식: 인앱 브라우저가 980px 데스크탑 폭으로 열면 `html{zoom}`으로 400px 기준까지 확대하고
`--vh100`을 `100dvh / zoom`으로 나눠 화면을 꽉 채운다. `?fit=1` 강제 / `?fit=0` 끄기.

## 타일

기본은 **Esri World Dark Gray Canvas**(키 필요 없음, © Esri·HERE·Garmin·OpenStreetMap)로 다크 UI에 맞췄고,
타일 오류가 5회 이상 나면 자동으로 **OSM 기본 타일**(tile.openstreetmap.org)로 바꾼다.
(CARTO 다크 타일은 지금 API 키를 요구해서 "API KEY REQUIRED" 워터마크가 찍혀 제외했다.)

## 점검용 손잡이

브라우저 콘솔에서 `window.__spot` (deriveRoom·seal·unseal·publish·pollServer·postPosition·setPos 등)을 쓸 수 있고,
로드 중 오류는 `window.__spotErrors` 배열에 쌓인다.
