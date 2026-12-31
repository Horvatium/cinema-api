// Samodejno podaljševanje sporeda (src/spored.js): pretekle predstave dobijo
// kopijo na prvem istem terminu v prihodnosti
const { podaljsajSpored } = require('../src/spored');
const { stenskiCasZdaj } = require('../src/time');
const { resetData } = require('./db-utils');
const { db, CUSTOMER_ID, seatIds } = require('./helpers');

const URA = 60 * 60 * 1000;
const DAN = 24 * URA;

// Seed ima svoje prihodnje predstave, ki bi se prekrivale s testnimi
beforeEach(async () => {
    await resetData();
    await db.query('DELETE FROM screenings');
});
afterAll(() => db.end());

// Stenski čas, od zdaj zamaknjen za `ms`, na celo sekundo kot v bazi
const cas = (ms) => new Date(Math.floor(stenskiCasZdaj().getTime() / 1000) * 1000 + ms);
const zamakni = (datum, ms) => new Date(datum.getTime() + ms);

const dodaj = async (zacetek, moznosti = {}) => {
    const { film = 1, dvorana = 1, trajanje = 2 * URA, cena = '7.00', aktivna = 1 } = moznosti;
    const [r] = await db.query(
        'INSERT INTO screenings (film_id, room_id, start_time, end_time, price, active) VALUES (?, ?, ?, ?, ?, ?)',
        [film, dvorana, zacetek, zamakni(zacetek, trajanje), cena, aktivna]
    );
    return r.insertId;
};

const prihodnje = async () => {
    const [rows] = await db.query(
        'SELECT * FROM screenings WHERE start_time > ? ORDER BY start_time, id',
        [stenskiCasZdaj()]
    );
    return rows;
};

describe('podaljsajSpored', () => {
    it('pretekla predstava dobi kopijo čez teden dni z enakimi podatki', async () => {
        const zacetek = cas(-DAN);
        await dodaj(zacetek, { film: 3, dvorana: 2, trajanje: 99 * 60 * 1000, cena: '8.50' });

        expect(await podaljsajSpored()).toBe(1);

        const [kopija, ...ostale] = await prihodnje();
        expect(ostale).toHaveLength(0);
        expect(kopija).toMatchObject({
            film_id: 3,
            room_id: 2,
            price: '8.50',
            active: 1,
            start_time: zamakni(zacetek, 7 * DAN),
            end_time: zamakni(zacetek, 7 * DAN + 99 * 60 * 1000),
        });
    });

    it('stara predstava izpred več tednov dobi eno kopijo v prihodnjem tednu', async () => {
        const zacetek = cas(-24 * DAN);
        await dodaj(zacetek);

        expect(await podaljsajSpored()).toBe(1);

        const [kopija] = await prihodnje();
        expect(kopija.start_time).toEqual(zamakni(zacetek, 28 * DAN));
    });

    it('prihodnjih in neaktivnih predstav ne kopira', async () => {
        await dodaj(cas(DAN));
        await dodaj(cas(-DAN), { aktivna: 0 });

        expect(await podaljsajSpored()).toBe(0);
        expect(await prihodnje()).toHaveLength(1);
    });

    it('ponovni zagon ne ustvari dvojnikov', async () => {
        await dodaj(cas(-DAN));
        await dodaj(cas(-2 * DAN));

        expect(await podaljsajSpored()).toBe(2);
        expect(await podaljsajSpored()).toBe(0);
        expect(await prihodnje()).toHaveLength(2);
    });

    it('sočasna zagona ne ustvarita dvojnikov', async () => {
        await dodaj(cas(-DAN));

        const ustvarjene = await Promise.all([podaljsajSpored(), podaljsajSpored()]);

        expect(ustvarjene.sort()).toEqual([0, 1]);
        expect(await prihodnje()).toHaveLength(1);
    });

    it('več starih predstav z istim terminom ustvari eno kopijo, po najnovejši', async () => {
        await dodaj(cas(-DAN - 4 * 7 * DAN), { film: 1, cena: '6.00' });
        await dodaj(cas(-DAN), { film: 2, cena: '9.00' });

        expect(await podaljsajSpored()).toBe(1);

        const [kopija] = await prihodnje();
        expect(kopija).toMatchObject({ film_id: 2, price: '9.00' });
    });

    it('odpovedana predstava na ciljnem terminu prepreči kopijo', async () => {
        const zacetek = cas(-DAN);
        await dodaj(zacetek);
        const odpovedana = await dodaj(zamakni(zacetek, 7 * DAN), { aktivna: 0 });

        expect(await podaljsajSpored()).toBe(0);

        const rows = await prihodnje();
        expect(rows.map((r) => [r.id, r.active])).toEqual([[odpovedana, 0]]);
    });

    it('termin, ki mu je najnovejša predstava odpovedana, se ne nadaljuje', async () => {
        await dodaj(cas(-DAN - 7 * DAN), { film: 1 });
        await dodaj(cas(-DAN), { film: 1, aktivna: 0 });
        // Ista ura v drugi dvorani in druga ura v isti dvorani sta druga termina
        await dodaj(cas(-DAN - 7 * DAN), { film: 2, dvorana: 2 });
        await dodaj(cas(-DAN - 7 * DAN + 5 * URA), { film: 3 });

        expect(await podaljsajSpored()).toBe(2);
        expect((await prihodnje()).map((r) => r.film_id)).toEqual([2, 3]);
    });

    it('ukinjen termin se nadaljuje, ko skrbnik vanj doda novo predstavo', async () => {
        await dodaj(cas(-DAN - 14 * DAN), { film: 1 });
        await dodaj(cas(-DAN - 7 * DAN), { film: 1, aktivna: 0 });
        expect(await podaljsajSpored()).toBe(0);

        await dodaj(cas(-DAN), { film: 4, cena: '9.50' });

        expect(await podaljsajSpored()).toBe(1);
        const [kopija] = await prihodnje();
        expect(kopija).toMatchObject({ film_id: 4, price: '9.50', active: 1 });
    });

    it('nadomestna predstava ob istem začetku kot odpovedana ohrani termin', async () => {
        const zacetek = cas(-DAN);
        await dodaj(zacetek, { film: 1, aktivna: 0 });
        await dodaj(zacetek, { film: 5 });

        expect(await podaljsajSpored()).toBe(1);
        expect((await prihodnje())[0].film_id).toBe(5);
    });

    it('prekrivanje z aktivno predstavo prepreči kopijo samo v isti dvorani', async () => {
        const zacetek = cas(-DAN);
        await dodaj(zacetek, { dvorana: 1 });
        await dodaj(zacetek, { dvorana: 2 });
        // Začne se uro po ciljnem terminu, ko bi kopija v dvorani 1 še trajala
        await dodaj(zamakni(zacetek, 7 * DAN + URA), { dvorana: 1 });

        expect(await podaljsajSpored()).toBe(1);

        const kopije = (await prihodnje()).filter(
            (r) => r.start_time.getTime() === zacetek.getTime() + 7 * DAN
        );
        expect(kopije.map((r) => r.room_id)).toEqual([2]);
    });

    it('stare predstave in njenih rezervacij ne spremeni', async () => {
        const id = await dodaj(cas(-DAN));
        const [sedez] = await seatIds(1, 'A', [1]);
        const [rezervacija] = await db.query(
            "INSERT INTO reservations (user_id, screening_id, status, total_price) VALUES (?, ?, 'confirmed', 7.00)",
            [CUSTOMER_ID, id]
        );
        await db.query('INSERT INTO reservation_seats (reservation_id, seat_id) VALUES (?, ?)', [
            rezervacija.insertId,
            sedez,
        ]);
        const stanje = async () => [
            (await db.query('SELECT * FROM screenings WHERE id = ?', [id]))[0],
            (await db.query('SELECT * FROM reservations'))[0],
            (await db.query('SELECT * FROM reservation_seats'))[0],
        ];
        const prej = await stanje();

        expect(await podaljsajSpored()).toBe(1);

        expect(await stanje()).toEqual(prej);
    });
});
